import assert from "node:assert/strict"
import { afterAll, beforeAll, describe, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  openWebGpuChromium,
  type PageWebGpuAdapter,
  webGpuAdapterLabel,
  webGpuAdapterMode,
  verifyWebGpuAdapter,
  webGpuE2eServerPort,
} from "../../webgpu-sdk/tests/chromium-webgpu-adapter.ts"
import {
  buildSdl3ContractTestWasm,
  buildSdl3Demo,
  type BuiltSdl3Demo,
} from "../scripts/build-demo.ts"
import type { Sdl3E2eOutput } from "./browser-e2e-page.ts"

const ADAPTER_MODE = webGpuAdapterMode()
const ADAPTER_LABEL = webGpuAdapterLabel(ADAPTER_MODE)

/* The studio asks for 3.2 Core; a core context of any later version satisfies it. */
const STUDIO_REQUESTED_GL_VERSION = 32
const GL_VERSION_SCALE = 10

const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
} as const

const STABILITY_RUNS = 3
const TEST_TIMEOUT_MS = 240_000
const MIN_INIT_LIT_PIXELS = 2000
const MIN_INIT_ANIM_DIFF_PIXELS = 300
const MIN_ORBIT_DIFF_PIXELS = 500
const MAX_RESET_DIFF_PIXELS = 50
const MIN_PICK_DIFF_PIXELS = 500
const MIN_SHRINK_LIT_PIXELS = 800
const MIN_REGROW_LIT_PIXELS = 1500
const MIN_RESIZE_ANIM_DIFF_PIXELS = 200
const MIN_HIDPI_LIT_PIXELS = 5000
const MIN_CONTRACT_REINIT_LIT_PIXELS = 1000
const WATCH_MAGENTA_MIN_R = 200
const WATCH_MAGENTA_MAX_G = 60
const WATCH_MAGENTA_MIN_B = 190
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

let demo: BuiltSdl3Demo
let scratchDir: string | undefined
let server: ReturnType<typeof Bun.serve> | undefined
let baseUrl: string

beforeAll(async () => {
  demo = await buildSdl3Demo()
  const contractWasm = buildSdl3ContractTestWasm(demo)
  const scratchRoot = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
  scratchDir = mkdtempSync(join(scratchRoot, "w4a-sdl3-e2e-"))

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
    ["/wasm/sdl3-gl-studio.wasm", { body: Bun.file(demo.studioWasm), type: "application/wasm" }],
    [
      "/wasm/sdl3-gl-contract-test.wasm",
      { body: Bun.file(contractWasm), type: "application/wasm" },
    ],
  ])

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: webGpuE2eServerPort(),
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

function assertStudioOutput(out: Sdl3E2eOutput): void {
  assert.equal(
    out.exitCode,
    0,
    `sdl3-gl-studio failed (exit ${out.exitCode}):\nstdout:\n${out.stdout}\nstderr:\n${out.stderr}`,
  )
  const glMatch = out.stdout.match(/SDL3_READY driver=wayland gl=(\d+)\.(\d+) \(Core Profile\)/)
  assert.ok(glMatch, `Missing SDL3_READY Core Profile line in stdout:\n${out.stdout}`)
  const glVersion = Number(glMatch[1]) * GL_VERSION_SCALE + Number(glMatch[2])
  assert.ok(
    glVersion >= STUDIO_REQUESTED_GL_VERSION,
    `The studio requests GL 3.2 Core and got ${glMatch[1]}.${glMatch[2]}:\n${out.stdout}`,
  )
  assert.ok(!out.stderr.includes("WebGPU error"), `Unexpected WebGPU error:\n${out.stderr}`)
  assert.ok(!out.stderr.includes("device lost"), `Unexpected WebGPU device lost:\n${out.stderr}`)

  /* 1. Multi-window open, titles, and independent 3D animation. */
  assert.equal(out.win1Title, "Wink 3D Viewport")
  assert.equal(out.win2Title, "Wink Shader Monitor")
  assert.deepEqual(out.win1InitSize, { width: 320, height: 240 })
  assert.deepEqual(out.win2InitSize, { width: 240, height: 240 })
  assert.ok(
    out.win1InitLitPixels > MIN_INIT_LIT_PIXELS,
    `win1 lit pixels too low: ${out.win1InitLitPixels}`,
  )
  assert.ok(
    out.win2InitLitPixels > MIN_INIT_LIT_PIXELS,
    `win2 lit pixels too low: ${out.win2InitLitPixels}`,
  )
  assert.ok(
    out.win1AnimDiffPixels > MIN_INIT_ANIM_DIFF_PIXELS,
    `win1 did not animate: ${out.win1AnimDiffPixels}`,
  )
  assert.ok(
    out.win2AnimDiffPixels > MIN_INIT_ANIM_DIFF_PIXELS,
    `win2 did not animate: ${out.win2AnimDiffPixels}`,
  )

  /* 2 & 4. Keyboard Space pause, pointer drag orbit, and R reset. */
  assert.ok(out.stdout.includes("SDL3_KEY action=toggle_spin paused=1"), "Missing spin pause log")
  assert.equal(out.pausedDiffPixels, 0, `Paused frame still changed: ${out.pausedDiffPixels}`)
  assert.ok(out.stdout.includes("SDL3_ORBIT window=1"), "Missing pointer orbit log")
  assert.ok(
    out.dragOrbitDiffPixels > MIN_ORBIT_DIFF_PIXELS,
    `Pointer drag did not change 3D orbit pixels: ${out.dragOrbitDiffPixels}`,
  )
  assert.ok(out.stdout.includes("SDL3_KEY action=reset_camera"), "Missing camera reset log")
  assert.ok(
    out.resetVsPreDragDiffPixels < MAX_RESET_DIFF_PIXELS,
    `Reset camera diverged from pre-drag baseline: ${out.resetVsPreDragDiffPixels}`,
  )

  /* 3. Real glReadPixels picking on 3D mesh (obj=1) and background (obj=0). */
  assert.ok(out.stdout.includes("SDL3_PICK window=1 obj=1"), `Missing mesh pick:\n${out.stdout}`)
  assert.ok(out.stdout.includes("SDL3_PICK window=1 obj=0"), `Missing bg pick:\n${out.stdout}`)
  assert.ok(
    out.pickHighlightDiffPixels > MIN_PICK_DIFF_PIXELS,
    `Mesh pick did not visually highlight: ${out.pickHighlightDiffPixels}`,
  )

  /* 5. Live shrink, regrow, continued animation, and 2x HiDPI scale with synchronous event watch. */
  assert.ok(
    out.stdout.includes("SDL3_RESIZE_WATCH_REDRAW window=1"),
    `Expected synchronous resize event watch redraw:\n${out.stdout}`,
  )
  assert.deepEqual(out.shrinkSize, { width: 200, height: 160 })
  assert.ok(
    out.shrinkResizeGen > out.win1InitResizeGen,
    `Expected shrink frame to use newer binding generation (${out.shrinkResizeGen} <= ${out.win1InitResizeGen})`,
  )
  assert.ok(
    out.shrinkLitPixels > MIN_SHRINK_LIT_PIXELS,
    `Shrink lit pixels too low: ${out.shrinkLitPixels}`,
  )
  assert.deepEqual(out.regrowSize, { width: 280, height: 220 })
  assert.ok(
    out.regrowResizeGen > out.shrinkResizeGen,
    `Expected regrow frame to use newer binding generation (${out.regrowResizeGen} <= ${out.shrinkResizeGen})`,
  )
  assert.ok(
    out.regrowLitPixels > MIN_REGROW_LIT_PIXELS,
    `Regrow lit pixels too low: ${out.regrowLitPixels}`,
  )
  assert.ok(
    out.afterResizeAnimDiffPixels > MIN_RESIZE_ANIM_DIFF_PIXELS,
    `Window 1 stopped animating after resize: ${out.afterResizeAnimDiffPixels}`,
  )
  assert.deepEqual(out.hidpiSize, { width: 560, height: 440 })
  assert.ok(
    out.hidpiResizeGen > out.regrowResizeGen,
    `Expected HiDPI frame to use newer binding generation (${out.hidpiResizeGen} <= ${out.regrowResizeGen})`,
  )
  assert.ok(
    out.hidpiLitPixels > MIN_HIDPI_LIT_PIXELS,
    `HiDPI lit pixels too low: ${out.hidpiLitPixels}`,
  )
  assert.ok(out.stdout.includes("pixel=560x440"), `Missing HiDPI resize log:\n${out.stdout}`)

  /* 6. Closing Window 1 keeps Window 2 rendering uninterrupted with shared GL objects. */
  assert.ok(out.stdout.includes("SDL3_WINDOW_CLOSED window=1"), "Missing Window 1 close log")
  assert.ok(
    out.win2AfterWin1CloseLitPixels > MIN_REGROW_LIT_PIXELS,
    `Window 2 stopped rendering after Window 1 closed: ${out.win2AfterWin1CloseLitPixels}`,
  )
  assert.ok(
    out.win2AfterWin1CloseAnimDiffPixels > MIN_RESIZE_ANIM_DIFF_PIXELS,
    `Window 2 stopped animating after Window 1 closed: ${out.win2AfterWin1CloseAnimDiffPixels}`,
  )

  /* 7. Repeated open/close lifecycle & clean exit with latched WebGPU/device-loss check. */
  assert.ok(out.stdout.includes("SDL3_WINDOW_REOPENED slot=1"), "Missing reopen log")
  assert.ok(
    out.reopenedLitPixels > MIN_INIT_LIT_PIXELS,
    `Reopened window lit too low: ${out.reopenedLitPixels}`,
  )
  assert.ok(
    out.reopenedAnimDiffPixels > MIN_RESIZE_ANIM_DIFF_PIXELS,
    `Reopened window did not animate: ${out.reopenedAnimDiffPixels}`,
  )
  assert.ok(out.stdout.includes("SDL3_WINDOW_CLOSED window=2"), "Missing Window 2 close log")
  const okMatch = out.stdout.match(/SDL3_STUDIO_OK webgpu_errors=0 device_lost=0 peak_pages=(\d+)/)
  assert.ok(
    okMatch,
    `Missing clean shutdown marker with zero errors/device_lost and peak_pages:\n${out.stdout}`,
  )
  const peakPages = Number(okMatch[1])
  assert.ok(peakPages > 0, `Expected positive peak_pages, got ${peakPages}`)

  /* 8. Contract test: swap interval, context sharing, closed clipboard reader, and lost-device reinit. */
  assert.equal(
    out.contract.exitCode,
    0,
    `sdl3-gl-contract-test failed (exit ${out.contract.exitCode}):\nstdout:\n${out.contract.stdout}\nstderr:\n${out.contract.stderr}`,
  )
  assert.ok(
    out.contract.clipboardOffers.includes("text/plain;charset=utf-8"),
    `Expected UTF-8 text MIME offer in clipboard selection: ${JSON.stringify(out.contract.clipboardOffers)}`,
  )
  assert.equal(
    out.contract.clipboardText,
    "waffle-clipboard-payload",
    `Expected live clipboard readback after closed reader survival, got ${JSON.stringify(out.contract.clipboardText)}`,
  )
  assert.ok(
    out.contract.postClipboardLitPixels > MIN_CONTRACT_REINIT_LIT_PIXELS,
    `Post-clipboard GL swap lit pixels too low: ${out.contract.postClipboardLitPixels}`,
  )
  assert.deepEqual(out.contract.watchResizeSize, { width: 224, height: 168 })
  assert.ok(
    out.contract.watchResizeGen > out.contract.preWatchResizeGen,
    `Expected watch-only resize frame to use newer binding generation (${out.contract.watchResizeGen} <= ${out.contract.preWatchResizeGen})`,
  )
  const [watchR, watchG, watchB] = out.contract.watchResizeCenterRgb
  assert.ok(
    watchR >= WATCH_MAGENTA_MIN_R && watchG <= WATCH_MAGENTA_MAX_G && watchB >= WATCH_MAGENTA_MIN_B,
    `Expected watch-only magenta frame RGB, got [${watchR}, ${watchG}, ${watchB}]`,
  )
  assert.ok(
    out.contract.stdout.includes(
      "SDL3_CONTRACT_OK swap_interval=1 share_isolation=1 share_survival=1 clipboard_closed_reader=1 resize_watch_only_frame=1 device_loss_reinit=1",
    ),
    `Missing contract test pass marker:\n${out.contract.stdout}`,
  )
  assert.ok(
    out.contract.reinitLitPixels > MIN_CONTRACT_REINIT_LIT_PIXELS,
    `Reinit window lit pixels too low: ${out.contract.reinitLitPixels}`,
  )
}

async function runSingleBrowserPass(): Promise<{
  readonly adapter: PageWebGpuAdapter
  readonly output: Sdl3E2eOutput
}> {
  const browser = await openWebGpuChromium(ADAPTER_MODE)
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    const consoleErrors: string[] = []
    page.on("pageerror", (err) => consoleErrors.push(String(err)))
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })

    await page.goto(baseUrl, { waitUntil: "load" })
    const adapter = await verifyWebGpuAdapter(ADAPTER_MODE, page)
    const output = await page.evaluate(async () => {
      const fn = (globalThis as { __runSdl3StudioE2e?: () => Promise<Sdl3E2eOutput> })
        .__runSdl3StudioE2e
      if (!fn) throw new Error("Missing __runSdl3StudioE2e entrypoint")
      return await fn()
    })

    assertStudioOutput(output)
    assert.deepEqual(consoleErrors, [], `Browser console errors: ${consoleErrors.join("; ")}`)
    return { adapter, output }
  } finally {
    await browser.close()
  }
}

async function runAndMaybeRecordPass(run: number): Promise<void> {
  const { adapter, output } = await runSingleBrowserPass()
  const reportPath = process.env.SDL3_E2E_CAPTURE_JSON
  if (reportPath && run === 1) {
    writeFileSync(reportPath, JSON.stringify({ sizes: demo.sizes, adapter, output }, null, 2))
  }
}

describe(`SDL3 Wayland + Wink multi-window interactive OpenGL Chromium ${ADAPTER_LABEL} E2E`, () => {
  for (let run = 1; run <= STABILITY_RUNS; run += 1) {
    test(
      `real Chromium ${ADAPTER_LABEL} pass ${run}/${STABILITY_RUNS}`,
      () => runAndMaybeRecordPass(run),
      TEST_TIMEOUT_MS,
    )
  }
})
