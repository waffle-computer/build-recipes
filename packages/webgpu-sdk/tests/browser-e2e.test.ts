import assert from "node:assert/strict"
import { afterAll, beforeAll, describe, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { chromium } from "playwright"
import { wasiTarget } from "@waffle-os/runtime/tooling"
import {
  buildWebGpuSdk,
  linkWebGpuGuest,
  sdkDemosDir,
  type BuiltWebGpuSdk,
} from "../scripts/build-sdk.ts"
import { runtimePackageRoot } from "../scripts/build-wayland-sdk.ts"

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

setDefaultTimeout(120_000)

const SHELL_HTML = `<!doctype html><html><body><script type="module" src="/app.js"></script></body></html>`

async function bundleBrowserEntry(outdir: string, entry: string): Promise<Blob> {
  const built = await Bun.build({ entrypoints: [entry], target: "browser", outdir })
  assert.ok(built.success, `Failed to bundle ${entry}: ${JSON.stringify(built.logs)}`)
  const js = built.outputs.find((output) => output.kind === "entry-point")
  assert.ok(js, `Missing entry output for ${entry}`)
  return js
}

interface E2ePageOutput {
  readonly headless: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
  }
  readonly wayland: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly frame1Size: { readonly width: number; readonly height: number }
    readonly frame1CenterPixel: readonly number[]
    readonly frame1CornerPixel: readonly number[]
    readonly frame2Size: { readonly width: number; readonly height: number }
    readonly frame2CenterPixel: readonly number[]
  }
}

let sdk: BuiltWebGpuSdk
let scratchDir: string
let server: ReturnType<typeof Bun.serve>
let baseUrl: string

beforeAll(async () => {
  sdk = await buildWebGpuSdk([wasiTarget])
  const demoWasm = linkWebGpuGuest(sdk, {
    target: wasiTarget,
    name: "wgpu_demo",
    sources: [join(sdkDemosDir, "wgpu_demo.c")],
  })
  const waylandWasm = linkWebGpuGuest(sdk, {
    target: wasiTarget,
    name: "wgpu_wayland_triangle",
    sources: [join(sdkDemosDir, "wgpu_wayland_triangle.c"), sdk.wayland.xdgShellProtocolC],
    includeWayland: true,
    extraCFlags: ["-Wno-unused-parameter"],
  })

  scratchDir = mkdtempSync(join(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir(), "w1b-e2e-bundle-"))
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
    ["/wasm/wgpu_demo.wasm", { body: Bun.file(demoWasm), type: "application/wasm" }],
    ["/wasm/wgpu_wayland_triangle.wasm", { body: Bun.file(waylandWasm), type: "application/wasm" }],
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

describe("Chromium SwiftShader real WebGPU E2E (wgpu_demo + wgpu_wayland_triangle)", () => {
  for (let run = 1; run <= STABILITY_RUNS; run += 1) {
    test(`real Chromium SwiftShader pass ${run}/${STABILITY_RUNS}`, async () => {
      const browser = await chromium.launch({
        headless: true,
        args: [...SOFTWARE_WEBGPU_ARGS],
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
          const fn = (globalThis as { __runWebGpuSdkE2e?: () => Promise<E2ePageOutput> })
            .__runWebGpuSdkE2e
          if (!fn) throw new Error("Missing __runWebGpuSdkE2e entrypoint")
          return await fn()
        })

        assert.equal(
          result.headless.exitCode,
          0,
          `wgpu_demo failed (exit ${result.headless.exitCode}):\nstdout: ${result.headless.stdout}\nstderr: ${result.headless.stderr}`,
        )
        assert.ok(result.headless.stdout.includes("DEMO_OK"), "Missing DEMO_OK")
        assert.ok(result.headless.stdout.includes("COMPUTE_OK count=256"), "Missing COMPUTE_OK")
        assert.ok(
          result.headless.stdout.includes("MULTISLICE_OK bytes=1100000"),
          "Missing MULTISLICE_OK",
        )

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
          r1! <= 15 && g1! >= 240 && b1! <= 15 && a1 === 255,
          `Frame 1 center pixel must be bright green, got [${result.wayland.frame1CenterPixel.join(",")}]`,
        )
        const [cr1, cg1, cb1, ca1] = result.wayland.frame1CornerPixel
        assert.ok(
          cr1! <= 15 && cg1! <= 15 && cb1! >= 55 && cb1! <= 72 && ca1 === 255,
          `Frame 1 corner pixel must be clear dark blue, got [${result.wayland.frame1CornerPixel.join(",")}]`,
        )

        assert.deepEqual(result.wayland.frame2Size, { width: 192, height: 160 })
        const [r2, g2, b2, a2] = result.wayland.frame2CenterPixel
        assert.ok(
          r2! >= 240 && g2! >= 115 && g2! <= 145 && b2! <= 15 && a2 === 255,
          `Frame 2 center pixel after live resize must be bright orange, got [${result.wayland.frame2CenterPixel.join(",")}]`,
        )
        assert.deepEqual(consoleErrors, [], `Browser errors: ${consoleErrors.join("; ")}`)
      } finally {
        await browser.close()
      }
    }, 120_000)
  }
})
