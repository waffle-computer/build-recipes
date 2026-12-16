import assert from "node:assert/strict"
import { afterAll, beforeAll, describe, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  WEBGPU_ADAPTER_MODE,
  openWebGpuChromium,
  verifyWebGpuAdapter,
  webGpuAdapterLabel,
  webGpuAdapterMode,
  webGpuE2eServerPort,
  type PageWebGpuAdapter,
} from "../../webgpu-sdk/tests/chromium-webgpu-adapter.ts"
import { sha256Bytes } from "../../wink/scripts/common.ts"
import {
  buildEpoxyTest,
  loadPrebuiltEpoxyTest,
  type BuiltEpoxyTest,
} from "../scripts/build-test.ts"
import type { EpoxyE2eOutput } from "./browser-e2e-page.ts"

/* SwiftShader caps Wink at GL 3.2 Core (256 compute invocations); Blender needs 4.3 on hardware. */
const SWIFTSHADER_CORE_VERSION = 32
const HARDWARE_MIN_CORE_VERSION = 43
const MIN_ES_VERSION = 30
const DRAW_RGBA = [230, 120, 10, 255] as const
const CLEAR_RGBA = [16, 32, 64, 255] as const
const PIXEL_TOLERANCE = 2
const BLENDER_EXTENSIONS = ["GL_ARB_clip_control", "GL_ARB_shader_draw_parameters"] as const
const STABILITY_RUNS = 3
const TEST_TIMEOUT_MS = 240_000
const RECEIPT_SCHEMA = "waffle-epoxy-wink-receipt/1"
const SHELL_HTML = `<!doctype html><html><body><script type="module" src="/app.js"></script></body></html>`
const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
} as const

setDefaultTimeout(TEST_TIMEOUT_MS)

const adapterMode = webGpuAdapterMode()
let built: BuiltEpoxyTest
let scratchDir: string | undefined
let server: ReturnType<typeof Bun.serve> | undefined
let baseUrl: string

async function bundleBrowserEntry(outdir: string, entry: string): Promise<Blob> {
  const result = await Bun.build({ entrypoints: [entry], target: "browser", outdir })
  assert.ok(result.success, `Failed to bundle ${entry}: ${JSON.stringify(result.logs)}`)
  const js = result.outputs.find((output) => output.kind === "entry-point")
  assert.ok(js, `Missing entry output for ${entry}`)
  return js
}

type RouteBody = { readonly body: Blob | string; readonly type: string }
type Route = readonly [string, RouteBody]

const WORKER_ROUTES = [
  ["fs", "@waffle-os/runtime/workers/fs"],
  ["process-owner", "@waffle-os/runtime/workers/process-owner"],
  ["preview1", "@waffle-os/runtime/workers/preview1"],
  ["notification", "@waffle-os/runtime/workers/notification"],
  ["display", "@waffle-os/runtime/workers/display"],
] as const

beforeAll(async () => {
  const prebuiltDir = process.env.EPOXY_WINK_PREBUILT_DIR
  built = prebuiltDir ? loadPrebuiltEpoxyTest(prebuiltDir) : await buildEpoxyTest()
  scratchDir = mkdtempSync(join(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir(), "epoxy-wink-e2e-"))
  const outRoot = scratchDir
  const appJs = await bundleBrowserEntry(
    join(outRoot, "app"),
    resolve(import.meta.dirname, "browser-e2e-page.ts"),
  )
  const workers = await Promise.all(
    WORKER_ROUTES.map(async ([routeName, specifier]) => {
      const js = await bundleBrowserEntry(
        join(outRoot, routeName),
        fileURLToPath(import.meta.resolve(specifier)),
      )
      return [
        `/workers/${routeName}.js`,
        { body: js, type: "text/javascript; charset=utf-8" },
      ] as const
    }),
  )
  const staticRoutes: readonly Route[] = [
    ["/", { body: SHELL_HTML, type: "text/html; charset=utf-8" }],
    ["/app.js", { body: appJs, type: "text/javascript; charset=utf-8" }],
    [
      "/wasm/epoxy-wink-test.wasm",
      { body: Bun.file(built.preparedWasmPath), type: "application/wasm" },
    ],
    [
      "/wasm/epoxy-wink-test.receipt.json",
      { body: JSON.stringify(built.receipt), type: "application/json; charset=utf-8" },
    ],
  ]
  const routes = new Map<string, RouteBody>(staticRoutes.concat(workers))
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: webGpuE2eServerPort(),
    fetch(request) {
      const entry = routes.get(new URL(request.url).pathname)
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
    if (server) await server.stop(true)
  } finally {
    if (scratchDir) rmSync(scratchDir, { recursive: true, force: true })
  }
})

export interface EpoxyReport {
  readonly coreVersion: number
  readonly glslVersion: number
  readonly esVersion: number
  readonly glVersionString: string
  readonly renderer: string
  readonly coreExtensions: number
  readonly esExtensions: number
  readonly blenderExtensions: Readonly<Record<string, boolean>>
  readonly drawCenter: readonly number[]
  readonly drawCorner: readonly number[]
}

function matchLine(stdout: string, pattern: RegExp, label: string): RegExpMatchArray {
  const match = stdout.match(pattern)
  assert.ok(match, `Missing ${label} in guest output:\n${stdout}`)
  return match
}

function parseRgba(text: string | undefined): number[] {
  return (text ?? "").split(",").map(Number)
}

function parseExtensionLine(stdout: string, api: string): number {
  const match = matchLine(
    stdout,
    new RegExp(
      `^EPOXY_EXTENSIONS api=${api} listed=(\\d+) mismatches=(\\d+) absent_checked=(\\d+)$`,
      "m",
    ),
    `EPOXY_EXTENSIONS ${api}`,
  )
  assert.equal(Number(match[2]), 0, `${api}: epoxy_has_gl_extension disagreed with glGetStringi`)
  assert.ok(Number(match[3]) > 0, `${api}: no absent-extension checks ran`)
  return Number(match[1])
}

export function parseEpoxyReport(stdout: string): EpoxyReport {
  const core = matchLine(
    stdout,
    /^EPOXY_CORE gl_version=(\d+) glsl_version=(\d+) desktop=1 wink_version=(\d+)\.(\d+)$/m,
    "EPOXY_CORE",
  )
  const strings = matchLine(
    stdout,
    /^EPOXY_STRINGS version="([^"]*)" renderer="([^"]*)"$/m,
    "EPOXY_STRINGS",
  )
  const es = matchLine(stdout, /^EPOXY_ES gl_version=(\d+) desktop=0$/m, "EPOXY_ES")
  const draw = matchLine(stdout, /^EPOXY_DRAW center=([\d,]+) corner=([\d,]+)$/m, "EPOXY_DRAW")
  const blenderExtensions = Object.fromEntries(
    BLENDER_EXTENSIONS.map((name) => {
      const match = matchLine(
        stdout,
        new RegExp(`^EPOXY_BLENDER_EXTENSION name=${name} present=([01])$`, "m"),
        name,
      )
      return [name, match[1] === "1"]
    }),
  )
  return {
    coreVersion: Number(core[1]),
    glslVersion: Number(core[2]),
    esVersion: Number(es[1]),
    glVersionString: strings[1] ?? "",
    renderer: strings[2] ?? "",
    coreExtensions: parseExtensionLine(stdout, "core"),
    esExtensions: parseExtensionLine(stdout, "es"),
    blenderExtensions,
    drawCenter: parseRgba(draw[1]),
    drawCorner: parseRgba(draw[2]),
  }
}

function assertPixelNear(
  actual: readonly number[],
  expected: readonly number[],
  label: string,
): void {
  assert.equal(actual.length, expected.length, `${label}: expected RGBA, got ${actual.join(",")}`)
  const off = actual.some(
    (value, index) => Math.abs(value - (expected[index] ?? 0)) > PIXEL_TOLERANCE,
  )
  assert.ok(!off, `${label}: got ${actual.join(",")}, expected ${expected.join(",")}`)
}

/* The adapter itself is checked by verifyWebGpuAdapter; these are the GL versions Wink derives. */
function assertModeExpectations(report: EpoxyReport): void {
  if (adapterMode === WEBGPU_ADAPTER_MODE.SWIFTSHADER) {
    assert.equal(report.coreVersion, SWIFTSHADER_CORE_VERSION, "SwiftShader: Wink core version")
    return
  }
  assert.ok(
    report.coreVersion >= HARDWARE_MIN_CORE_VERSION,
    `Hardware: core ${report.coreVersion} < 43`,
  )
  for (const name of BLENDER_EXTENSIONS) {
    assert.ok(report.blenderExtensions[name], `Hardware: ${name} missing`)
  }
}

interface PassEvidence {
  readonly run: number
  readonly pageAdapter: PageWebGpuAdapter
  readonly output: EpoxyE2eOutput
  readonly report: EpoxyReport | null
  readonly userAgent: string
}

function writeReceipt({ run, pageAdapter, output, report, userAgent }: PassEvidence): void {
  const receiptDir = process.env.EPOXY_WINK_RECEIPT_DIR
  if (!receiptDir) return
  const receipt = {
    schema: RECEIPT_SCHEMA,
    adapterMode,
    host: `${process.platform}-${process.arch}`,
    run,
    userAgent,
    pageAdapter,
    libEpoxySha256: built.libEpoxySha256,
    testWasmSha256: sha256Bytes(readFileSync(built.preparedWasmPath)),
    exitCode: output.exitCode,
    report,
    stdout: output.stdout,
  }
  writeFileSync(
    join(receiptDir, `epoxy-wink-${adapterMode}-run${run}.json`),
    `${JSON.stringify(receipt, null, 2)}\n`,
  )
}

async function runPass(run: number): Promise<void> {
  const browser = await openWebGpuChromium(adapterMode)
  try {
    const page = await (await browser.newContext()).newPage()
    const consoleErrors: string[] = []
    page.on("pageerror", (err) => consoleErrors.push(String(err)))
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })
    await page.goto(baseUrl, { waitUntil: "load" })
    const pageAdapter = await verifyWebGpuAdapter(adapterMode, page)
    const output = await page.evaluate(async () => {
      const fn = (globalThis as { __runEpoxyE2e?: () => Promise<EpoxyE2eOutput> }).__runEpoxyE2e
      if (!fn) throw new Error("Missing __runEpoxyE2e entrypoint")
      return await fn()
    })
    const userAgent = await page.evaluate(() => navigator.userAgent)
    const transcript = `stdout:\n${output.stdout}\nstderr:\n${output.stderr}`
    let report: EpoxyReport | null = null
    try {
      assert.equal(output.exitCode, 0, `epoxy-wink-test exit ${output.exitCode}\n${transcript}`)
      assert.ok(!output.stdout.includes("EPOXY_FAIL"), `Guest checks failed\n${transcript}`)
      assert.match(
        output.stdout,
        /^EPOXY_WINK_DONE failures=0 webgpu_errors=0 device_lost=0$/m,
        transcript,
      )
      report = parseEpoxyReport(output.stdout)
      assert.ok(report.esVersion >= MIN_ES_VERSION, `ES version ${report.esVersion}`)
      assertPixelNear(report.drawCenter, DRAW_RGBA, "Triangle center pixel")
      assertPixelNear(report.drawCorner, CLEAR_RGBA, "Clear corner pixel")
      assertModeExpectations(report)
      assert.deepEqual(consoleErrors, [], `Browser console errors: ${consoleErrors.join("; ")}`)
    } finally {
      writeReceipt({ run, pageAdapter, output, report, userAgent })
    }
  } finally {
    await browser.close()
  }
}

describe(`libepoxy over Wink on Chromium (${webGpuAdapterLabel(adapterMode)})`, () => {
  for (let run = 1; run <= STABILITY_RUNS; run += 1) {
    test(
      `epoxy version, extensions and draw, pass ${run}/${STABILITY_RUNS}`,
      () => runPass(run),
      TEST_TIMEOUT_MS,
    )
  }
})
