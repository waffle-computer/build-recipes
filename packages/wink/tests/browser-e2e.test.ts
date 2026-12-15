import assert from "node:assert/strict"
import { afterAll, beforeAll, describe, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { chromium } from "playwright"
import { buildWinkDemos, type BuiltWinkDemos } from "../scripts/build-demos.ts"
import { runtimePackageRoot } from "../scripts/common.ts"
import type { WinkE2eOutput } from "./browser-e2e-page.ts"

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

let demos: BuiltWinkDemos
let scratchDir: string
let server: ReturnType<typeof Bun.serve>
let baseUrl: string

beforeAll(async () => {
  demos = await buildWinkDemos()
  scratchDir = mkdtempSync("/work/tmp/w2-wink-e2e-")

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
    ["/wasm/wink_smoke.wasm", { body: Bun.file(demos.smokeWasm), type: "application/wasm" }],
    ["/wasm/wink-gears.wasm", { body: Bun.file(demos.gearsWasm), type: "application/wasm" }],
    ["/wasm/wink-gl33-scene.wasm", { body: Bun.file(demos.sceneWasm), type: "application/wasm" }],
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

function assertWinkSmokeMatchesDonor(smoke: WinkE2eOutput["smoke"]): void {
  const combined = `${smoke.stdout}\n${smoke.stderr}`
  assert.ok(
    combined.includes("versions: core 32, compat 32, es 32"),
    `Expected SwiftShader versions 32/32/32:\n${combined}`,
  )
  assert.ok(
    combined.includes("WAFFLE_SMOKE_SUMMARY failed=128 webgpu_errors=0 device_lost=0"),
    `Expected exact donor parity (failed=128, webgpu_errors=0, device_lost=0):\n${combined}`,
  )
  assert.equal(smoke.exitCode, 128, `Expected wink_smoke exit code 128 matching donor control`)
  assert.ok(combined.includes("OpenGL ES 3.2"), "Missing OpenGL ES 3.2 version string")
  assert.ok(combined.includes("3.2 (Core Profile)"), "Missing GL 3.2 Core version string")
  assert.ok(
    combined.includes("3.2 (Compatibility Profile)"),
    "Missing GL 3.2 Compatibility version string",
  )
  assert.ok(combined.includes("-- native compression"), "Missing native compression pass")
  assert.ok(combined.includes("-- cpu-decoded compression"), "Missing CPU-decoded compression pass")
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

  assert.deepEqual(gears.frame1Size, { width: 256, height: 256 })
  assert.deepEqual(gears.frame2Size, { width: 256, height: 256 })
  assert.deepEqual(gears.frame3Size, { width: 192, height: 160 })
  assert.deepEqual(gears.frame4Size, { width: 320, height: 240 })
  assert.deepEqual(gears.frame5Size, { width: 320, height: 240 })

  assert.ok(
    gears.frame1LitPixels > 2000,
    `Expected >2000 lit gear pixels on frame 1, got ${gears.frame1LitPixels}`,
  )
  assert.ok(
    gears.frame2LitPixels > 2000,
    `Expected >2000 lit gear pixels on frame 2, got ${gears.frame2LitPixels}`,
  )
  assert.ok(
    gears.frame1To2DiffPixels > 500,
    `Expected >500 changed pixels between consecutive gear frames, got ${gears.frame1To2DiffPixels}`,
  )
  assert.ok(
    gears.frame3LitPixels > 1000,
    `Expected >1000 lit gear pixels after shrink, got ${gears.frame3LitPixels}`,
  )
  assert.ok(
    gears.frame4LitPixels > 2000,
    `Expected >2000 lit gear pixels after regrow, got ${gears.frame4LitPixels}`,
  )
  assert.ok(
    gears.frame4To5DiffPixels > 500,
    `Expected >500 changed pixels animating after resize, got ${gears.frame4To5DiffPixels}`,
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
  assert.deepEqual(scene.frame1Size, { width: 256, height: 256 })
  assert.ok(scene.litPixels > 3000, `Expected >3000 lit 3D scene pixels, got ${scene.litPixels}`)

  const [lr, , lb, la] = scene.leftPixel
  assert.ok(
    lr! >= 110 && lr! > lb! + 50 && la === 255,
    `Left 3D cube must be lit warm red/amber, got [${scene.leftPixel.join(",")}]`,
  )
  const [rr, rg, rb, ra] = scene.rightPixel
  assert.ok(
    rg! >= 95 && rb! >= 100 && rb! > rr! + 50 && ra === 255,
    `Right 3D cube must be lit cool cyan/teal, got [${scene.rightPixel.join(",")}]`,
  )
  const [cr, cg, cb, ca] = scene.cornerPixel
  assert.ok(
    cr! <= 40 && cg! <= 45 && cb! <= 55 && ca === 255,
    `Corner pixel must be dark background, got [${scene.cornerPixel.join(",")}]`,
  )
}

describe("Wink OpenGL/GLES over WebGPU + Wayland Chromium SwiftShader E2E", () => {
  for (let run = 1; run <= STABILITY_RUNS; run += 1) {
    test(`real Chromium SwiftShader pass ${run}/${STABILITY_RUNS}`, async () => {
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

        assertWinkSmokeMatchesDonor(result.smoke)
        assertGearsPassed(result.gears)
        assertScenePassed(result.scene)
        assert.deepEqual(consoleErrors, [], `Browser console errors: ${consoleErrors.join("; ")}`)
      } finally {
        await browser.close()
      }
    }, 240_000)
  }
})
