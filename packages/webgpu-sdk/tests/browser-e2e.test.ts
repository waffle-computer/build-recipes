import assert from "node:assert/strict"
import { afterAll, beforeAll, describe, setDefaultTimeout, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { BrowserE2eResult, ProcessTextOutput } from "./browser-e2e-page.ts"
import { serveGpuPage } from "./browser-e2e-server.ts"
import {
  openWebGpuChromium,
  webGpuAdapterLabel,
  webGpuAdapterMode,
  verifyWebGpuAdapter,
} from "./chromium-webgpu-adapter.ts"
import { WASI_THREADS_TARGET, wasiTarget } from "@waffle-os/runtime/tooling"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { buildWebGpuSdk, linkWebGpuGuest, sdkDemosDir } from "../scripts/build-sdk.ts"

const ADAPTER_MODE = webGpuAdapterMode()
const ADAPTER_LABEL = webGpuAdapterLabel(ADAPTER_MODE)

const STABILITY_RUNS = 3
const TEST_TIMEOUT_MS = 120_000
const THREADED_GPU_MAX_MEMORY_BYTES = 64 * 1024 * 1024
const PIXEL_LOW_MAX = 15
const PIXEL_HIGH_MIN = 240
const PIXEL_ORANGE_G_MIN = 115
const PIXEL_ORANGE_G_MAX = 145
const PIXEL_BLUE_BG_MIN = 55
const PIXEL_BLUE_BG_MAX = 72
const PIXEL_ALPHA_OPAQUE = 255

setDefaultTimeout(TEST_TIMEOUT_MS)

function assertOrangePixel(pixel: readonly number[], label: string): void {
  const [r, g, b, a] = pixel
  assert.ok(
    r! >= PIXEL_HIGH_MIN &&
      g! >= PIXEL_ORANGE_G_MIN &&
      g! <= PIXEL_ORANGE_G_MAX &&
      b! <= PIXEL_LOW_MAX &&
      a === PIXEL_ALPHA_OPAQUE,
    `${label} must be bright orange, got [${pixel.join(",")}]`,
  )
}

function assertMagentaPixel(pixel: readonly number[], label: string): void {
  const [r, g, b, a] = pixel
  assert.ok(
    r! >= PIXEL_HIGH_MIN && g! <= PIXEL_LOW_MAX && b! >= PIXEL_HIGH_MIN && a === PIXEL_ALPHA_OPAQUE,
    `${label} must be bright magenta, got [${pixel.join(",")}]`,
  )
}

function assertYellowPixel(pixel: readonly number[], label: string): void {
  const [r, g, b, a] = pixel
  assert.ok(
    r! >= PIXEL_HIGH_MIN && g! >= PIXEL_HIGH_MIN && b! <= PIXEL_LOW_MAX && a === PIXEL_ALPHA_OPAQUE,
    `${label} must be bright yellow, got [${pixel.join(",")}]`,
  )
}

function assertThreadedWebGpuMainPassed(output: ProcessTextOutput, label: string): void {
  assert.equal(
    output.exitCode,
    0,
    `${label} failed (exit ${output.exitCode}):\nstdout: ${output.stdout}\nstderr: ${output.stderr}`,
  )
  assert.ok(output.stdout.includes("PRE_ARRIVAL_OK elems=256"), `${label}: missing PRE_ARRIVAL_OK`)
  assert.ok(
    output.stdout.includes("CONCURRENT_HANDOFF_OK handoff=8 concurrent=8"),
    `${label}: missing CONCURRENT_HANDOFF_OK`,
  )
  assert.ok(
    output.stdout.includes("INFLIGHT_WAIT_CANCEL_OK"),
    `${label}: missing INFLIGHT_WAIT_CANCEL_OK`,
  )
  assert.ok(
    output.stdout.includes("THREADED_WEBGPU_E2E_OK errors=0 lost=0"),
    `${label}: missing THREADED_WEBGPU_E2E_OK`,
  )
}

let server: Awaited<ReturnType<typeof serveGpuPage>> | undefined

beforeAll(async () => {
  const sdk = await buildWebGpuSdk([wasiTarget, WASI_THREADS_TARGET])
  const demoWasm = linkWebGpuGuest(sdk, {
    target: wasiTarget,
    name: "wgpu_demo",
    sources: [join(sdkDemosDir, "wgpu_demo.c")],
  })
  const threadedRawWasm = linkWebGpuGuest(sdk, {
    target: WASI_THREADS_TARGET,
    name: "wgpu_threaded_e2e",
    sources: [join(sdkDemosDir, "wgpu_threaded_e2e.c")],
    maxMemoryBytes: THREADED_GPU_MAX_MEMORY_BYTES,
  })
  const waylandWasm = linkWebGpuGuest(sdk, {
    target: wasiTarget,
    name: "wgpu_wayland_triangle",
    sources: [join(sdkDemosDir, "wgpu_wayland_triangle.c"), sdk.wayland.xdgShellProtocolC],
    includeWayland: true,
    extraCFlags: ["-Wno-unused-parameter"],
  })
  const twoWindowWasm = linkWebGpuGuest(sdk, {
    target: wasiTarget,
    name: "wgpu_wayland_two_window",
    sources: [join(sdkDemosDir, "wgpu_wayland_two_window.c"), sdk.wayland.xdgShellProtocolC],
    includeWayland: true,
    extraCFlags: ["-Wno-unused-parameter"],
  })

  const preparedThreaded = await withPinnedProgramPreparation((prepare) =>
    prepare("wgpu_threaded_e2e").prepare(new Uint8Array(readFileSync(threadedRawWasm))),
  )
  server = await serveGpuPage(import.meta.dirname, {
    "/wasm/wgpu_demo.wasm": Bun.file(demoWasm),
    "/wasm/wgpu_threaded_e2e.wasm": new Blob([Uint8Array.from(preparedThreaded.bytes)], {
      type: "application/wasm",
    }),
    "/wasm/wgpu_threaded_e2e.receipt.json": new Blob(
      [JSON.stringify(preparedThreaded.operation.receipt)],
      { type: "application/json" },
    ),
    "/wasm/wgpu_wayland_triangle.wasm": Bun.file(waylandWasm),
    "/wasm/wgpu_wayland_two_window.wasm": Bun.file(twoWindowWasm),
  })
})

afterAll(async () => {
  await server?.close()
})

function assertPrograms(result: BrowserE2eResult): void {
  assert.equal(
    result.headless.exitCode,
    0,
    `wgpu_demo failed (exit ${result.headless.exitCode}):\nstdout: ${result.headless.stdout}\nstderr: ${result.headless.stderr}`,
  )
  assert.ok(result.headless.stdout.includes("DEMO_OK"), "Missing DEMO_OK")
  assert.ok(result.headless.stdout.includes("COMPUTE_OK count=256"), "Missing COMPUTE_OK")
  assert.ok(result.headless.stdout.includes("MULTISLICE_OK bytes=1100000"), "Missing MULTISLICE_OK")
  assert.ok(
    result.headless.stdout.includes("ASYNC_PIPELINE_DUP_CONST_OK"),
    "Missing ASYNC_PIPELINE_DUP_CONST_OK",
  )
  assert.ok(
    result.headless.stdout.includes("ASYNC_PIPELINE_CHECK_OK"),
    "Missing ASYNC_PIPELINE_CHECK_OK",
  )
  assert.ok(
    result.headless.stdout.includes("MANY_LIVE_OBJECTS_OK count=8000"),
    "Missing MANY_LIVE_OBJECTS_OK",
  )

  assertThreadedWebGpuMainPassed(result.threadedMain, "wgpu_threaded_e2e main")
  assert.equal(
    result.threadedTeardown.exitCode,
    0,
    `wgpu_threaded_e2e teardown failed (exit ${result.threadedTeardown.exitCode}):\nstdout: ${result.threadedTeardown.stdout}\nstderr: ${result.threadedTeardown.stderr}`,
  )
  assert.ok(
    result.threadedTeardown.stdout.includes("TEARDOWN_INFLIGHT_OK"),
    "Missing TEARDOWN_INFLIGHT_OK",
  )
  assertThreadedWebGpuMainPassed(result.threadedPostTeardown, "wgpu_threaded_e2e post-teardown")

  assert.equal(
    result.wayland.exitCode,
    0,
    `wgpu_wayland_triangle failed (exit ${result.wayland.exitCode}):\nstdout: ${result.wayland.stdout}\nstderr: ${result.wayland.stderr}`,
  )
  assert.ok(result.wayland.stdout.includes("WAYLAND_FRAME 1 128x128"))
  assert.ok(result.wayland.stdout.includes("WAYLAND_FRAME 2 192x160"))
  assert.ok(result.wayland.stdout.includes("WAYLAND_DEMO_OK"))

  assert.deepEqual(result.wayland.frame1Size, { width: 128, height: 128 })
  const [r1, g1, b1, a1] = result.wayland.frame1CenterPixel
  assert.ok(
    r1! <= PIXEL_LOW_MAX &&
      g1! >= PIXEL_HIGH_MIN &&
      b1! <= PIXEL_LOW_MAX &&
      a1 === PIXEL_ALPHA_OPAQUE,
    `Frame 1 center pixel must be bright green, got [${result.wayland.frame1CenterPixel.join(",")}]`,
  )
  const [cr1, cg1, cb1, ca1] = result.wayland.frame1CornerPixel
  assert.ok(
    cr1! <= PIXEL_LOW_MAX &&
      cg1! <= PIXEL_LOW_MAX &&
      cb1! >= PIXEL_BLUE_BG_MIN &&
      cb1! <= PIXEL_BLUE_BG_MAX &&
      ca1 === PIXEL_ALPHA_OPAQUE,
    `Frame 1 corner pixel must be clear dark blue, got [${result.wayland.frame1CornerPixel.join(",")}]`,
  )

  assert.deepEqual(result.wayland.frame2Size, { width: 192, height: 160 })
  assertOrangePixel(result.wayland.frame2CenterPixel, "Frame 2 center pixel after live resize")

  assert.equal(
    result.twoWindow.exitCode,
    0,
    `wgpu_wayland_two_window failed (exit ${result.twoWindow.exitCode}):\nstdout: ${result.twoWindow.stdout}\nstderr: ${result.twoWindow.stderr}`,
  )
  assert.ok(result.twoWindow.stdout.includes("A_HELD_TIMEOUT_OK"))
  assert.ok(result.twoWindow.stdout.includes("B_ADVANCED_WHILE_A_HELD_OK"))
  assert.ok(result.twoWindow.stdout.includes("A_RESIZE_BEFORE_TICK_OK 192x160"))
  assert.ok(result.twoWindow.stdout.includes("A_CREDIT_RECOVERED_OK"))
  assert.ok(result.twoWindow.stdout.includes("A_CLOSE_BEFORE_TICK_OK"))
  assert.ok(result.twoWindow.stdout.includes("TWO_WINDOW_WAYLAND_OK"))
  assert.equal(result.twoWindow.aPublishedBeforeRelease, 0)
  assert.deepEqual(result.twoWindow.aHeld1Size, { width: 128, height: 128 })
  assert.deepEqual(result.twoWindow.aHeld2Size, { width: 192, height: 160 })
  assert.deepEqual(result.twoWindow.aReleasedSize, { width: 192, height: 160 })
  assertMagentaPixel(result.twoWindow.bFrame2CenterPixel, "Window B frame 2 while A held")
  assertYellowPixel(result.twoWindow.bFrame3CenterPixel, "Window B frame 3 while A held")
  assertOrangePixel(
    result.twoWindow.aCenterPixelAfterRelease,
    "Window A frame after credit recovery",
  )
}

async function runPass(): Promise<void> {
  const browser = await openWebGpuChromium(ADAPTER_MODE)
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    const consoleErrors: string[] = []
    page.on("pageerror", (err) => consoleErrors.push(String(err)))
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })

    assert.ok(server)
    await page.goto(server.url, { waitUntil: "load" })
    await verifyWebGpuAdapter(ADAPTER_MODE, page)
    const result = await page.evaluate(async () => {
      const fn = (globalThis as { __runWebGpuSdkE2e?: () => Promise<BrowserE2eResult> })
        .__runWebGpuSdkE2e
      if (!fn) throw new Error("Missing __runWebGpuSdkE2e entrypoint")
      return await fn()
    })

    assertPrograms(result)
    assert.deepEqual(consoleErrors, [], `Browser errors: ${consoleErrors.join("; ")}`)
  } finally {
    await browser.close()
  }
}

describe(`Chromium ${ADAPTER_LABEL} real WebGPU E2E (headless + single & two-window Wayland)`, () => {
  for (let run = 1; run <= STABILITY_RUNS; run += 1) {
    test(`real Chromium ${ADAPTER_LABEL} pass ${run}/${STABILITY_RUNS}`, runPass, TEST_TIMEOUT_MS)
  }
})
