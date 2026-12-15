import assert from "node:assert/strict"
import { afterAll, beforeAll, describe, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"
import {
  buildWinkDemos,
  buildWinkLifecycleTestWasm,
  type BuiltWinkDemos,
} from "../scripts/build-demos.ts"
import type { FatalRevokeCaseOutput, WinkE2eOutput } from "./browser-e2e-page.ts"
import { assertSmokePassesAndFeatureChange } from "./smoke-report.ts"

const SOFTWARE_WEBGPU_ARGS = [
  "--enable-unsafe-webgpu",
  "--enable-features=Vulkan",
  "--use-vulkan=swiftshader",
  "--use-webgpu-adapter=swiftshader",
  "--use-angle=swiftshader",
  "--disable-vulkan-surface",
] as const

const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
} as const

const STABILITY_RUNS = 3
const TEST_TIMEOUT_MS = 240_000
const DONOR_SMOKE_FAILURES = 128
const GEARS_INIT_DIM = 256
const GEARS_SHRINK_W = 192
const GEARS_SHRINK_H = 160
const GEARS_REGROW_W = 320
const GEARS_REGROW_H = 240
const MIN_GEAR_LIT_PIXELS = 2000
const MIN_GEAR_SHRINK_LIT_PIXELS = 1000
const MIN_GEAR_DIFF_PIXELS = 500
const MIN_SCENE_LIT_PIXELS = 3000
const LEFT_CUBE_RED_MIN = 110
const RIGHT_CUBE_GREEN_MIN = 95
const RIGHT_CUBE_BLUE_MIN = 100
const CUBE_CHANNEL_DELTA_MIN = 50
const BG_RED_MAX = 40
const BG_GREEN_MAX = 45
const BG_BLUE_MAX = 55
const PIXEL_ALPHA_OPAQUE = 255
const THREADED_WIN_DIM = 128
const THREADED_PIXEL_TOLERANCE = 8
const THREADED_TEX_R = 200
const THREADED_TEX_G = 160
const THREADED_MAX_PEAK_PAGES = 3072
const THREADED_TEX_B = 240
const LIFECYCLE_INITIAL_BIND_ATTEMPTS = 1
const LIFECYCLE_SWAP_REBIND_ATTEMPTS = 4
const LIFECYCLE_SAME_SIZE_REVOKED_ATTEMPTS = 5
const LIFECYCLE_FRAME3_GREEN: readonly [number, number, number, number] = [38, 235, 64, 255]
const LIFECYCLE_FRAME4_MAGENTA: readonly [number, number, number, number] = [230, 51, 230, 255]
const SHELL_HTML = `<!doctype html><html><body><script type="module" src="/app.js"></script></body></html>`

setDefaultTimeout(TEST_TIMEOUT_MS)

async function bundleBrowserEntry(outdir: string, entry: string): Promise<Blob> {
  const built = await Bun.build({ entrypoints: [entry], target: "browser", outdir })
  assert.ok(built.success, `Failed to bundle ${entry}: ${JSON.stringify(built.logs)}`)
  const js = built.outputs.find((output) => output.kind === "entry-point")
  assert.ok(js, `Missing entry output for ${entry}`)
  return js
}

function resolveWorkerEntry(specifier: string): string {
  return fileURLToPath(import.meta.resolve(specifier))
}

let demos: BuiltWinkDemos
let scratchDir: string | undefined
let server: ReturnType<typeof Bun.serve> | undefined
let baseUrl: string

beforeAll(async () => {
  demos = await buildWinkDemos()
  const lifecycleWasm = buildWinkLifecycleTestWasm(demos.wink, demos.sdk)
  scratchDir = mkdtempSync(join(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir(), "w2-wink-e2e-"))

  const [appJs, fsJs, procOwnerJs, preview1Js, notificationJs, displayJs] = await Promise.all([
    bundleBrowserEntry(
      join(scratchDir, "app"),
      resolve(import.meta.dirname, "browser-e2e-page.ts"),
    ),
    bundleBrowserEntry(join(scratchDir, "fs"), resolveWorkerEntry("@waffle-os/runtime/workers/fs")),
    bundleBrowserEntry(
      join(scratchDir, "proc"),
      resolveWorkerEntry("@waffle-os/runtime/workers/process-owner"),
    ),
    bundleBrowserEntry(
      join(scratchDir, "p1"),
      resolveWorkerEntry("@waffle-os/runtime/workers/preview1"),
    ),
    bundleBrowserEntry(
      join(scratchDir, "notif"),
      resolveWorkerEntry("@waffle-os/runtime/workers/notification"),
    ),
    bundleBrowserEntry(
      join(scratchDir, "disp"),
      resolveWorkerEntry("@waffle-os/runtime/workers/display"),
    ),
  ])

  const routes = new Map<string, { body: Blob | string; type: string }>([
    ["/", { body: SHELL_HTML, type: "text/html; charset=utf-8" }],
    ["/app.js", { body: appJs, type: "text/javascript; charset=utf-8" }],
    ["/workers/fs.js", { body: fsJs, type: "text/javascript; charset=utf-8" }],
    ["/workers/process-owner.js", { body: procOwnerJs, type: "text/javascript; charset=utf-8" }],
    ["/workers/preview1.js", { body: preview1Js, type: "text/javascript; charset=utf-8" }],
    ["/workers/notification.js", { body: notificationJs, type: "text/javascript; charset=utf-8" }],
    ["/workers/display.js", { body: displayJs, type: "text/javascript; charset=utf-8" }],
    ["/wasm/wink-lifecycle-test.wasm", { body: Bun.file(lifecycleWasm), type: "application/wasm" }],
    ["/wasm/wink_smoke.wasm", { body: Bun.file(demos.smokeWasm), type: "application/wasm" }],
    ["/wasm/wink-gears.wasm", { body: Bun.file(demos.gearsWasm), type: "application/wasm" }],
    ["/wasm/wink-gl33-scene.wasm", { body: Bun.file(demos.sceneWasm), type: "application/wasm" }],
    [
      "/wasm/wink-threaded-test.wasm",
      { body: Bun.file(demos.threadedTest.preparedWasmPath), type: "application/wasm" },
    ],
    [
      "/wasm/wink-threaded-test.receipt.json",
      { body: JSON.stringify(demos.threadedTest.receipt), type: "application/json; charset=utf-8" },
    ],
  ])

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      const entry = routes.get(path)
      if (!entry) return new Response("Not Found", { status: 404 })
      return new Response(entry.body, {
        headers: { ...ISOLATION_HEADERS, "Content-Type": entry.type },
      })
    },
  })
  baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(async () => {
  try {
    if (server) {
      await server.stop(true)
    }
  } finally {
    if (scratchDir) {
      rmSync(scratchDir, { recursive: true, force: true })
    }
  }
})

function assertLifecyclePassed(
  lifecycleExt: WinkE2eOutput["lifecycleExt"],
  lifecycle: WinkE2eOutput["lifecycle"],
): void {
  assert.equal(
    lifecycleExt.exitCode,
    0,
    `wink-lifecycle-test external-device failed (exit ${lifecycleExt.exitCode}):\nstdout: ${lifecycleExt.stdout}\nstderr: ${lifecycleExt.stderr}`,
  )
  assert.ok(
    lifecycleExt.stdout.includes("LIFECYCLE_EXT_OK ext_rejected=1"),
    `Unexpected external-device guest output:\n${lifecycleExt.stdout}\n${lifecycleExt.stderr}`,
  )
  assert.equal(
    lifecycle.exitCode,
    0,
    `wink-lifecycle-test failed (exit ${lifecycle.exitCode}):\nstdout: ${lifecycle.stdout}\nstderr: ${lifecycle.stderr}`,
  )
  assert.ok(
    lifecycle.stdout.includes(
      "LIFECYCLE_OK readback_ok=1 clean_shutdown_lost=0 injected_lost_survived=1 replacement_swap=1 same_size_retry=1 swap_rebind=1 same_size_revoked_rebind=1 webgpu_errors=0",
    ),
    `Unexpected lifecycle guest output:\n${lifecycle.stdout}\n${lifecycle.stderr}`,
  )
  assert.deepEqual(lifecycle.frame1Size, { width: 128, height: 128 })
  assert.deepEqual(lifecycle.frame2Size, { width: 192, height: 160 })
  assert.deepEqual(lifecycle.frame3Size, { width: 192, height: 160 })
  assert.deepEqual(lifecycle.frame4Size, { width: 192, height: 160 })
  assert.equal(lifecycle.bindAttemptsAfterFrame3, LIFECYCLE_SWAP_REBIND_ATTEMPTS)
  assert.equal(lifecycle.bindAttemptsAfterFrame4, LIFECYCLE_SAME_SIZE_REVOKED_ATTEMPTS)
  assert.ok(
    lifecycle.frame1LitPixels > MIN_GEAR_SHRINK_LIT_PIXELS,
    `Expected lit pixels on replacement-device frame 1, got ${lifecycle.frame1LitPixels}`,
  )
  assert.ok(
    lifecycle.frame2LitPixels > MIN_GEAR_SHRINK_LIT_PIXELS,
    `Expected lit pixels on same-size retry frame 2, got ${lifecycle.frame2LitPixels}`,
  )
  assert.ok(
    lifecycle.frame3LitPixels > MIN_GEAR_SHRINK_LIT_PIXELS,
    `Expected lit pixels on swap-rebind frame 3, got ${lifecycle.frame3LitPixels}`,
  )
  assert.ok(
    lifecycle.frame4LitPixels > MIN_GEAR_SHRINK_LIT_PIXELS,
    `Expected lit pixels on same-size revoked resize frame 4, got ${lifecycle.frame4LitPixels}`,
  )
  assertPixelNear(
    lifecycle.frame3CenterPixel,
    LIFECYCLE_FRAME3_GREEN,
    "Lifecycle Frame 3 (swap rebind after Reason.Resized)",
  )
  assertPixelNear(
    lifecycle.frame4CenterPixel,
    LIFECYCLE_FRAME4_MAGENTA,
    "Lifecycle Frame 4 (same-size wink_surface_resize after Reason.Resized)",
  )
}

function assertFatalRevokeCasePassed(label: string, out: FatalRevokeCaseOutput): void {
  assert.equal(
    out.exitCode,
    0,
    `${label} failed (exit ${out.exitCode}):\nstdout: ${out.stdout}\nstderr: ${out.stderr}`,
  )
  assert.ok(
    out.stdout.includes(
      "LIFECYCLE_FATAL_REVOKE_OK same_size_no_canvas=1 diff_size_no_canvas=1 swap_no_canvas=1 webgpu_errors=0",
    ),
    `Unexpected ${label} output:\n${out.stdout}\n${out.stderr}`,
  )
  assert.deepEqual(out.frame1Size, { width: 128, height: 128 })
  assert.ok(
    out.frame1LitPixels > MIN_GEAR_SHRINK_LIT_PIXELS,
    `Expected lit pixels on ${label} frame 1, got ${out.frame1LitPixels}`,
  )
  assert.equal(out.bindAttemptsBeforeRevoke, LIFECYCLE_INITIAL_BIND_ATTEMPTS)
  assert.equal(
    out.bindAttemptsAfterRevoke,
    out.bindAttemptsBeforeRevoke,
    `${label} must not request a new Wayland surface binding during resize or swap`,
  )
}

function assertWinkSmokeMatchesDonor(smoke: WinkE2eOutput["smoke"]): void {
  const combined = `${smoke.stdout}\n${smoke.stderr}`
  assert.ok(
    combined.includes("versions: core 32, compat 32, es 32"),
    `Expected SwiftShader versions 32/32/32:\n${combined}`,
  )
  assert.ok(
    combined.includes(
      `WAFFLE_SMOKE_SUMMARY failed=${DONOR_SMOKE_FAILURES} webgpu_errors=0 device_lost=0`,
    ),
    `Expected exact donor parity (failed=${DONOR_SMOKE_FAILURES}, webgpu_errors=0, device_lost=0):\n${combined}`,
  )
  assert.equal(
    smoke.exitCode,
    DONOR_SMOKE_FAILURES,
    `Expected wink_smoke exit code ${DONOR_SMOKE_FAILURES} matching donor control`,
  )
  assert.ok(combined.includes("OpenGL ES 3.2"), "Missing OpenGL ES 3.2 version string")
  assert.ok(combined.includes("3.2 (Core Profile)"), "Missing GL 3.2 Core version string")
  assert.ok(
    combined.includes("3.2 (Compatibility Profile)"),
    "Missing GL 3.2 Compatibility version string",
  )
  assertSmokePassesAndFeatureChange(smoke.stdout, smoke.stderr)
}

function assertGearsPassed(gears: WinkE2eOutput["gears"]): void {
  assert.equal(
    gears.exitCode,
    0,
    `wink-gears failed (exit ${gears.exitCode}):\nstdout: ${gears.stdout}\nstderr: ${gears.stderr}`,
  )
  assert.ok(gears.stdout.includes("GEARS_FRAME 1 256x256 angle=20"))
  assert.ok(gears.stdout.includes("GEARS_FRAME 2 256x256 angle=55"))
  assert.ok(gears.stdout.includes("GEARS_FRAME 3 192x160 angle=90"))
  assert.ok(gears.stdout.includes("GEARS_FRAME 4 320x240 angle=125"))
  assert.ok(gears.stdout.includes("GEARS_FRAME 5 320x240 angle=160"))
  assert.ok(gears.stdout.includes("GEARS_OK frames=5 webgpu_errors=0 device_lost=0"))

  assert.deepEqual(gears.frame1Size, { width: GEARS_INIT_DIM, height: GEARS_INIT_DIM })
  assert.deepEqual(gears.frame2Size, { width: GEARS_INIT_DIM, height: GEARS_INIT_DIM })
  assert.deepEqual(gears.frame3Size, { width: GEARS_SHRINK_W, height: GEARS_SHRINK_H })
  assert.deepEqual(gears.frame4Size, { width: GEARS_REGROW_W, height: GEARS_REGROW_H })
  assert.deepEqual(gears.frame5Size, { width: GEARS_REGROW_W, height: GEARS_REGROW_H })

  assert.ok(
    gears.frame1LitPixels > MIN_GEAR_LIT_PIXELS,
    `Expected >${MIN_GEAR_LIT_PIXELS} lit gear pixels on frame 1, got ${gears.frame1LitPixels}`,
  )
  assert.ok(
    gears.frame2LitPixels > MIN_GEAR_LIT_PIXELS,
    `Expected >${MIN_GEAR_LIT_PIXELS} lit gear pixels on frame 2, got ${gears.frame2LitPixels}`,
  )
  assert.ok(
    gears.frame1To2DiffPixels > MIN_GEAR_DIFF_PIXELS,
    `Expected >${MIN_GEAR_DIFF_PIXELS} changed pixels between consecutive gear frames, got ${gears.frame1To2DiffPixels}`,
  )
  assert.ok(
    gears.frame3LitPixels > MIN_GEAR_SHRINK_LIT_PIXELS,
    `Expected >${MIN_GEAR_SHRINK_LIT_PIXELS} lit gear pixels after shrink, got ${gears.frame3LitPixels}`,
  )
  assert.ok(
    gears.frame4LitPixels > MIN_GEAR_LIT_PIXELS,
    `Expected >${MIN_GEAR_LIT_PIXELS} lit gear pixels after regrow, got ${gears.frame4LitPixels}`,
  )
  assert.ok(
    gears.frame4To5DiffPixels > MIN_GEAR_DIFF_PIXELS,
    `Expected >${MIN_GEAR_DIFF_PIXELS} changed pixels animating after resize, got ${gears.frame4To5DiffPixels}`,
  )
}

function assertScenePassed(scene: WinkE2eOutput["scene"]): void {
  assert.equal(
    scene.exitCode,
    0,
    `wink-gl33-scene failed (exit ${scene.exitCode}):\nstdout: ${scene.stdout}\nstderr: ${scene.stderr}`,
  )
  assert.ok(scene.stdout.includes("SCENE_PICK_OK obj1=101 obj2=202 bg=0"))
  assert.ok(scene.stdout.includes("SCENE_FRAME 1 256x256"))
  assert.ok(scene.stdout.includes("SCENE_OK webgpu_errors=0 device_lost=0"))
  assert.deepEqual(scene.frame1Size, { width: GEARS_INIT_DIM, height: GEARS_INIT_DIM })
  assert.ok(
    scene.litPixels > MIN_SCENE_LIT_PIXELS,
    `Expected >${MIN_SCENE_LIT_PIXELS} lit 3D scene pixels, got ${scene.litPixels}`,
  )

  const [lr, , lb, la] = scene.leftPixel
  assert.ok(
    lr! >= LEFT_CUBE_RED_MIN && lr! > lb! + CUBE_CHANNEL_DELTA_MIN && la === PIXEL_ALPHA_OPAQUE,
    `Left 3D cube must be lit warm red/amber, got [${scene.leftPixel.join(",")}]`,
  )
  const [rr, rg, rb, ra] = scene.rightPixel
  assert.ok(
    rg! >= RIGHT_CUBE_GREEN_MIN &&
      rb! >= RIGHT_CUBE_BLUE_MIN &&
      rb! > rr! + CUBE_CHANNEL_DELTA_MIN &&
      ra === PIXEL_ALPHA_OPAQUE,
    `Right 3D cube must be lit cool cyan/teal, got [${scene.rightPixel.join(",")}]`,
  )
  const [cr, cg, cb, ca] = scene.cornerPixel
  assert.ok(
    cr! <= BG_RED_MAX && cg! <= BG_GREEN_MAX && cb! <= BG_BLUE_MAX && ca === PIXEL_ALPHA_OPAQUE,
    `Corner pixel must be dark background, got [${scene.cornerPixel.join(",")}]`,
  )
}

function assertPixelNear(
  pixel: readonly number[],
  expected: readonly [number, number, number, number],
  label: string,
): void {
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(pixel[i]! - expected[i]!) <= THREADED_PIXEL_TOLERANCE,
      `${label}: expected [${expected.join(",")}] (±${THREADED_PIXEL_TOLERANCE}), got [${pixel.join(",")}]`,
    )
  }
}

function assertThreadedWinkPassed(threaded: WinkE2eOutput["threaded"]): void {
  assert.equal(
    threaded.exitCode,
    0,
    `wink-threaded-test failed (exit ${threaded.exitCode}):\nstdout: ${threaded.stdout}\nstderr: ${threaded.stderr}`,
  )
  assert.ok(
    threaded.stdout.includes("WINK_PRE_ARRIVAL_OK bytes=256"),
    "Missing WINK_PRE_ARRIVAL_OK",
  )
  assert.ok(
    threaded.stdout.includes("WINK_CONTEXT_EXCLUSION_OK"),
    "Missing WINK_CONTEXT_EXCLUSION_OK",
  )
  assert.ok(threaded.stdout.includes("WINK_THREAD_A_FRAME1_OK"), "Missing WINK_THREAD_A_FRAME1_OK")
  assert.ok(
    threaded.stdout.includes("WINK_SHARED_RESOURCE_OK r=200 g=0 b=0"),
    "Missing WINK_SHARED_RESOURCE_OK",
  )
  assert.ok(
    threaded.stdout.includes("WINK_CONTEXT_HANDOFF_OK r=0 g=160 b=0"),
    "Missing WINK_CONTEXT_HANDOFF_OK",
  )
  assert.ok(
    threaded.stdout.includes("WINK_MAIN_AFTER_SIBLING_EXIT_OK r=0 g=0 b=240"),
    "Missing WINK_MAIN_AFTER_SIBLING_EXIT_OK",
  )
  const okMatch = threaded.stdout.match(
    /WINK_THREADED_OK webgpu_errors=0 device_lost=0 peak_pages=(\d+)/,
  )
  assert.ok(okMatch, `Missing WINK_THREADED_OK summary:\n${threaded.stdout}`)
  const peakPages = Number(okMatch[1])
  assert.ok(
    peakPages > 0 && peakPages <= THREADED_MAX_PEAK_PAGES,
    `Expected peak_pages in (0, ${THREADED_MAX_PEAK_PAGES}], got ${peakPages}`,
  )
  assert.deepEqual(threaded.frame1Size, { width: THREADED_WIN_DIM, height: THREADED_WIN_DIM })
  assert.deepEqual(threaded.frame2Size, { width: THREADED_WIN_DIM, height: THREADED_WIN_DIM })
  assert.deepEqual(threaded.frame3Size, { width: THREADED_WIN_DIM, height: THREADED_WIN_DIM })
  assertPixelNear(
    threaded.frame1CenterPixel,
    [THREADED_TEX_R, THREADED_TEX_G, THREADED_TEX_B, PIXEL_ALPHA_OPAQUE],
    "Threaded Frame 1 (Thread A lavender)",
  )
  assertPixelNear(
    threaded.frame2CenterPixel,
    [0, THREADED_TEX_G, 0, PIXEL_ALPHA_OPAQUE],
    "Threaded Frame 2 (Thread B handoff green)",
  )
  assertPixelNear(
    threaded.frame3CenterPixel,
    [0, 0, THREADED_TEX_B, PIXEL_ALPHA_OPAQUE],
    "Threaded Frame 3 (Main after sibling exit blue)",
  )
}

async function runSingleChromiumPass(run: number): Promise<void> {
  const browser = await chromium.launch({
    headless: true,
    args: Array.from(SOFTWARE_WEBGPU_ARGS),
  })
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    const consoleErrors: string[] = []
    page.on("pageerror", (err) => consoleErrors.push(String(err)))
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })

    await page.goto(baseUrl, { waitUntil: "load" })
    const result = await page.evaluate(async () => {
      const fn = (globalThis as { __runWinkE2e?: () => Promise<WinkE2eOutput> }).__runWinkE2e
      if (!fn) throw new Error("Missing __runWinkE2e entrypoint")
      return await fn()
    })

    const reportPath = process.env.WINK_E2E_CAPTURE_JSON
    if (reportPath && run === 1) {
      writeFileSync(reportPath, JSON.stringify({ sizes: demos.sizes, result }, null, 2))
    }

    assertLifecyclePassed(result.lifecycleExt, result.lifecycle)
    assertFatalRevokeCasePassed("Fatal revoke (GrantRevoked)", result.fatalGrantRevoked)
    assertFatalRevokeCasePassed("Fatal revoke (SurfaceLost)", result.fatalSurfaceLost)
    assertWinkSmokeMatchesDonor(result.smoke)
    assertGearsPassed(result.gears)
    assertScenePassed(result.scene)
    assertThreadedWinkPassed(result.threaded)
    assert.deepEqual(consoleErrors, [], `Browser console errors: ${consoleErrors.join("; ")}`)
  } finally {
    await browser.close()
  }
}
describe("Wink OpenGL/GLES over WebGPU + Wayland Chromium SwiftShader E2E", () => {
  for (let run = 1; run <= STABILITY_RUNS; run += 1) {
    test(
      `real Chromium SwiftShader pass ${run}/${STABILITY_RUNS}`,
      () => runSingleChromiumPass(run),
      TEST_TIMEOUT_MS,
    )
  }
})
