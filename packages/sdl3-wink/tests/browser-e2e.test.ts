import assert from "node:assert/strict"
import { afterAll, beforeAll, describe, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { chromium } from "playwright"
import { buildSdl3Demo, type BuiltSdl3Demo } from "../scripts/build-demo.ts"
import { runtimePackageRoot } from "../scripts/common.ts"
import type { Sdl3E2eOutput } from "./browser-e2e-page.ts"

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
const SHELL_HTML = `<!doctype html><html><body><script type="module" src="/app.js"></script></body></html>`

async function bundleBrowserEntry(outdir: string, entry: string): Promise<Blob> {
  const built = await Bun.build({ entrypoints: [entry], target: "browser", outdir })
  assert.ok(built.success, `Failed to bundle ${entry}: ${JSON.stringify(built.logs)}`)
  const js = built.outputs.find((output) => output.kind === "entry-point")
  assert.ok(js, `Missing entry output for ${entry}`)
  return js
}

let demo: BuiltSdl3Demo
let scratchDir: string
let server: ReturnType<typeof Bun.serve>
let baseUrl: string

beforeAll(async () => {
  demo = await buildSdl3Demo()
  const scratchRoot = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
  scratchDir = mkdtempSync(join(scratchRoot, "w4a-sdl3-e2e-"))

  const [appJs, fsJs, procOwnerJs, preview1Js, notificationJs, displayJs] = await Promise.all([
    bundleBrowserEntry(
      join(scratchDir, "app"),
      resolve(import.meta.dirname, "browser-e2e-page.ts"),
    ),
    bundleBrowserEntry(join(scratchDir, "fs"), join(runtimePackageRoot, "browser/fs-worker.ts")),
    bundleBrowserEntry(
      join(scratchDir, "proc"),
      join(runtimePackageRoot, "browser/process-owner-worker.ts"),
    ),
    bundleBrowserEntry(
      join(scratchDir, "p1"),
      join(runtimePackageRoot, "browser/preview1-worker.ts"),
    ),
    bundleBrowserEntry(
      join(scratchDir, "notif"),
      join(runtimePackageRoot, "browser/notification-worker.ts"),
    ),
    bundleBrowserEntry(
      join(scratchDir, "disp"),
      join(runtimePackageRoot, "browser/display/service-worker.ts"),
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
  if (server) {
    await server.stop(true)
  }
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true })
  }
})

function assertStudioOutput(out: Sdl3E2eOutput): void {
  assert.equal(
    out.exitCode,
    0,
    `sdl3-gl-studio failed (exit ${out.exitCode}):\nstdout:\n${out.stdout}\nstderr:\n${out.stderr}`,
  )
  assert.ok(
    out.stdout.includes("3.2 (Core Profile)"),
    `Expected OpenGL 3.2 Core Profile in stdout:\n${out.stdout}`,
  )
  assert.ok(!out.stderr.includes("WebGPU error"), `Unexpected WebGPU error:\n${out.stderr}`)
  assert.ok(!out.stderr.includes("device lost"), `Unexpected WebGPU device lost:\n${out.stderr}`)

  /* 1. Multi-window open, titles, and independent 3D animation. */
  assert.equal(out.win1Title, "Wink 3D Viewport")
  assert.equal(out.win2Title, "Wink Shader Monitor")
  assert.deepEqual(out.win1InitSize, { width: 320, height: 240 })
  assert.deepEqual(out.win2InitSize, { width: 240, height: 240 })
  assert.ok(out.win1InitLitPixels > 2000, `win1 lit pixels too low: ${out.win1InitLitPixels}`)
  assert.ok(out.win2InitLitPixels > 2000, `win2 lit pixels too low: ${out.win2InitLitPixels}`)
  assert.ok(out.win1AnimDiffPixels > 300, `win1 did not animate: ${out.win1AnimDiffPixels}`)
  assert.ok(out.win2AnimDiffPixels > 300, `win2 did not animate: ${out.win2AnimDiffPixels}`)

  /* 2 & 4. Keyboard Space pause, pointer drag orbit, and R reset. */
  assert.ok(out.stdout.includes("SDL3_KEY action=toggle_spin paused=1"), "Missing spin pause log")
  assert.equal(out.pausedDiffPixels, 0, `Paused frame still changed: ${out.pausedDiffPixels}`)
  assert.ok(out.stdout.includes("SDL3_ORBIT window=1"), "Missing pointer orbit log")
  assert.ok(
    out.dragOrbitDiffPixels > 500,
    `Pointer drag did not change 3D orbit pixels: ${out.dragOrbitDiffPixels}`,
  )
  assert.ok(out.stdout.includes("SDL3_KEY action=reset_camera"), "Missing camera reset log")
  assert.ok(
    out.resetVsPreDragDiffPixels < 50,
    `Reset camera diverged from pre-drag baseline: ${out.resetVsPreDragDiffPixels}`,
  )

  /* 3. Real glReadPixels picking on 3D mesh (obj=1) and background (obj=0). */
  assert.ok(out.stdout.includes("SDL3_PICK window=1 obj=1"), `Missing mesh pick:\n${out.stdout}`)
  assert.ok(out.stdout.includes("SDL3_PICK window=1 obj=0"), `Missing bg pick:\n${out.stdout}`)
  assert.ok(
    out.pickHighlightDiffPixels > 500,
    `Mesh pick did not visually highlight: ${out.pickHighlightDiffPixels}`,
  )

  /* 5. Live shrink, regrow, continued animation, and 2x HiDPI scale. */
  assert.deepEqual(out.shrinkSize, { width: 200, height: 160 })
  assert.ok(out.shrinkLitPixels > 800, `Shrink lit pixels too low: ${out.shrinkLitPixels}`)
  assert.deepEqual(out.regrowSize, { width: 280, height: 220 })
  assert.ok(out.regrowLitPixels > 1500, `Regrow lit pixels too low: ${out.regrowLitPixels}`)
  assert.ok(
    out.afterResizeAnimDiffPixels > 200,
    `Window 1 stopped animating after resize: ${out.afterResizeAnimDiffPixels}`,
  )
  assert.deepEqual(out.hidpiSize, { width: 560, height: 440 })
  assert.ok(out.hidpiLitPixels > 5000, `HiDPI lit pixels too low: ${out.hidpiLitPixels}`)
  assert.ok(out.stdout.includes("pixel=560x440"), `Missing HiDPI resize log:\n${out.stdout}`)

  /* 6. Closing Window 1 keeps Window 2 rendering uninterrupted with shared GL objects. */
  assert.ok(out.stdout.includes("SDL3_WINDOW_CLOSED window=1"), "Missing Window 1 close log")
  assert.ok(
    out.win2AfterWin1CloseLitPixels > 1500,
    `Window 2 stopped rendering after Window 1 closed: ${out.win2AfterWin1CloseLitPixels}`,
  )
  assert.ok(
    out.win2AfterWin1CloseAnimDiffPixels > 200,
    `Window 2 stopped animating after Window 1 closed: ${out.win2AfterWin1CloseAnimDiffPixels}`,
  )

  /* 7. Repeated open/close lifecycle & clean exit. */
  assert.ok(out.stdout.includes("SDL3_WINDOW_REOPENED slot=1"), "Missing reopen log")
  assert.ok(out.reopenedLitPixels > 2000, `Reopened window lit too low: ${out.reopenedLitPixels}`)
  assert.ok(
    out.reopenedAnimDiffPixels > 200,
    `Reopened window did not animate: ${out.reopenedAnimDiffPixels}`,
  )
  assert.ok(out.stdout.includes("SDL3_WINDOW_CLOSED window=2"), "Missing Window 2 close log")
  assert.ok(
    /SDL3_STUDIO_OK peak_pages=\d+/.test(out.stdout),
    `Missing clean shutdown marker with peak_pages:\n${out.stdout}`,
  )
}

async function runSingleBrowserPass(): Promise<Sdl3E2eOutput> {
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
    const output = await page.evaluate(async () => {
      const fn = (globalThis as { __runSdl3StudioE2e?: () => Promise<Sdl3E2eOutput> })
        .__runSdl3StudioE2e
      if (!fn) throw new Error("Missing __runSdl3StudioE2e entrypoint")
      return await fn()
    })

    assertStudioOutput(output)
    assert.deepEqual(consoleErrors, [], `Browser console errors: ${consoleErrors.join("; ")}`)
    return output
  } finally {
    await browser.close()
  }
}

describe("SDL3 Wayland + Wink multi-window interactive OpenGL Chromium SwiftShader E2E", () => {
  for (let run = 1; run <= STABILITY_RUNS; run += 1) {
    test(`real Chromium SwiftShader pass ${run}/${STABILITY_RUNS}`, async () => {
      const output = await runSingleBrowserPass()
      const reportPath = process.env.SDL3_E2E_CAPTURE_JSON
      if (reportPath && run === 1) {
        writeFileSync(reportPath, JSON.stringify({ sizes: demo.sizes, output }, null, 2))
      }
    }, 240_000)
  }
})
