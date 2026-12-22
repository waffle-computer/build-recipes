import assert from "node:assert/strict"
import { runtimeBuildInputs } from "@waffle-os/runtime/tooling"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { arch, cpus, platform, release, tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { gunzipSync } from "node:zlib"
import {
  chromium,
  firefox,
  webkit,
  type Browser,
  type BrowserContext,
  type Page,
  type Route,
} from "playwright"
import playwrightPkg from "playwright/package.json" with { type: "json" }
import { StdlibTar } from "../packages/python/src/stdlib-tar.ts"
import type {
  BrowserBorrowedStdlibMember,
  BrowserPayloadDescriptor,
  BrowserQualificationManifest,
} from "./family-browser-app.ts"
import { browserHelpers } from "./family-spec.ts"
import {
  PYTHON_PRODUCER_FILENAME,
  PYTHON_STDLIB_FILENAME,
  verifyPythonProducerReceipt,
  type PythonStdlibDescriptor,
} from "./payloads/python-descriptor.ts"
import { FAMILY, FAMILY_PAYLOAD_REQUIRES, MEDIA_TYPES } from "./release-schema.ts"
import { FamilyBrowserRoute } from "./browser/family-browser-routes.ts"
import { RUNTIME_WORKER, runtimeWorkerPath } from "./family-runtime-helpers.ts"
import type { VerifiedFamilyBundle } from "./family-bundle.ts"

const ENGINES = { chromium, firefox, webkit } as const
export type FamilyBrowser = keyof typeof ENGINES

const PLAYWRIGHT_SIGNALS_OFF = {
  handleSIGINT: false,
  handleSIGTERM: false,
  handleSIGHUP: false,
} as const

const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
} as const

const SHELL_HTML = `<!doctype html><body><script type="module" src="${FamilyBrowserRoute.APP}"></script></body>`
const CLOSE_TIMEOUT_MS = 15_000

async function bounded<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
  })
  try {
    return await Promise.race([operation, timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function navigateTestPage(
  page: Page,
  target: string,
  timeoutMs: number,
): Promise<ReturnType<Page["goto"]>> {
  if (page.context().browser()?.browserType().name() !== "webkit" || !/^https?:/.test(target)) {
    return page.goto(target, { timeout: timeoutMs })
  }
  // WebKit 325840 COOP navigation workaround: intercept exact document URL via fallback.
  const url = new URL(target)
  url.hash = ""
  const matches = new RegExp(`^${url.href.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}$`)
  const resume = (route: Route) => route.fallback()
  await page.route(matches, resume)
  let failed = false
  try {
    return await page.goto(target, { timeout: timeoutMs })
  } catch (error) {
    failed = true
    throw error
  } finally {
    const cleanup = page.unroute(matches, resume)
    if (failed) await cleanup.catch(() => {})
    else await cleanup
  }
}

async function bundleEntry(outdir: string, entry: string): Promise<Blob> {
  const built = await Bun.build({ entrypoints: [entry], target: "browser", outdir })
  assert.ok(built.success, `Failed to bundle ${entry}: ${JSON.stringify(built.logs)}`)
  const js = built.outputs.find((output) => output.kind === "entry-point")
  assert.ok(js, `No entry-point bundle emitted for ${entry}`)
  return js
}

const BORROWED_PYTHON_STDLIB_MEMBER = "Lib/this.py"

function extractBorrowedPythonStdlibMember(
  stdlibPath: string,
  descriptor: PythonStdlibDescriptor,
): BrowserBorrowedStdlibMember {
  const tarBytes = gunzipSync(readFileSync(stdlibPath), { maxOutputLength: descriptor.tarBytes })
  const parser = new StdlibTar({
    tarBytes: descriptor.tarBytes,
    payloadFiles: descriptor.payloadCount,
    payloadBytes: descriptor.payloadBytes,
  })
  parser.push(tarBytes)
  const files = parser.finish()
  const memberBytes = files.get(BORROWED_PYTHON_STDLIB_MEMBER)
  assert.ok(
    memberBytes && memberBytes.byteLength > 0,
    `Python stdlib archive missing borrowed member ${BORROWED_PYTHON_STDLIB_MEMBER}`,
  )
  return {
    path: `/${BORROWED_PYTHON_STDLIB_MEMBER}`,
    contentBase64: Buffer.from(memberBytes).toString("base64"),
  }
}

function servePythonStdlib(
  bundle: VerifiedFamilyBundle,
  routes: Map<string, { readonly body: Blob | string; readonly contentType: string }>,
): {
  readonly url: string
  readonly descriptor: PythonStdlibDescriptor
  readonly borrowedMember: BrowserBorrowedStdlibMember
} {
  const { descriptor } = verifyPythonProducerReceipt(
    bundle.publicDir,
    readFileSync(join(bundle.publicDir, PYTHON_PRODUCER_FILENAME)),
  )
  const stdlibPath = join(bundle.publicDir, PYTHON_STDLIB_FILENAME)
  const stdlibUrl = `/dist/${bundle.manifest.family}/${PYTHON_STDLIB_FILENAME}`
  routes.set(stdlibUrl, {
    body: Bun.file(stdlibPath, { type: "application/gzip" }),
    contentType: "application/gzip",
  })
  return {
    url: stdlibUrl,
    descriptor,
    borrowedMember: extractBorrowedPythonStdlibMember(stdlibPath, descriptor),
  }
}

function serveFamilyPayloads(
  bundle: VerifiedFamilyBundle,
  routes: Map<string, { readonly body: Blob | string; readonly contentType: string }>,
): readonly BrowserPayloadDescriptor[] {
  return bundle.manifest.payloads.map((payload) => {
    const url = `/dist/${bundle.manifest.family}/${payload.filename}`
    if (!routes.has(url)) {
      const payloadPath = join(bundle.publicDir, payload.filename)
      routes.set(url, {
        body: Bun.file(payloadPath, { type: MEDIA_TYPES.gzip }),
        contentType: MEDIA_TYPES.gzip,
      })
    }
    return {
      name: payload.name,
      filename: payload.filename,
      mountPath: payload.mountPath,
      url,
      descriptor: payload.descriptor,
    }
  })
}

function buildServedAssetsAndManifest(bundles: readonly VerifiedFamilyBundle[]): {
  readonly routes: Map<string, { readonly body: Blob | string; readonly contentType: string }>
  readonly manifest: BrowserQualificationManifest
} {
  const routes = new Map<string, { readonly body: Blob | string; readonly contentType: string }>()
  const families = bundles.map((bundle) => {
    const publicByName = new Map(bundle.manifest.publicFiles.map((file) => [file.filename, file]))
    const programs = bundle.manifest.programs.map((program) => {
      const wasmRecord = publicByName.get(program.wasm)
      assert.ok(wasmRecord, `Missing wasm file record ${program.wasm}`)
      const urlPath = `/dist/${bundle.manifest.family}/${program.wasm}`
      routes.set(urlPath, {
        body: Bun.file(join(bundle.publicDir, program.wasm), { type: "application/wasm" }),
        contentType: "application/wasm",
      })
      return {
        id: program.id,
        path: program.path,
        aliases: program.aliases,
        ...(program.argv0 ? { argv0: program.argv0 } : {}),
        url: urlPath,
        bytes: wasmRecord.bytes,
        sha256: wasmRecord.sha256,
        prepared: program.prepared,
      }
    })
    const helpers = browserHelpers(bundle.manifest.family).map(
      ({ id, path, aliases, evidence }) => {
        const record = bundle.manifest.evidenceFiles?.find((file) => file.path === evidence)
        assert.ok(record, `Missing verified fixture ${evidence}`)
        const url = `/${evidence}`
        routes.set(url, {
          body: Bun.file(join(bundle.bundleDir, evidence)),
          contentType: "application/wasm",
        })
        return { id, path, aliases, url, bytes: record.bytes, sha256: record.sha256 }
      },
    )
    const pythonStdlib =
      bundle.manifest.family === FAMILY.PYTHON ? servePythonStdlib(bundle, routes) : undefined
    const payloads = serveFamilyPayloads(bundle, routes)
    const requires = FAMILY_PAYLOAD_REQUIRES[bundle.manifest.family]
    return {
      family: bundle.manifest.family,
      programs,
      helpers,
      ...(pythonStdlib ? { pythonStdlib } : {}),
      ...(payloads.length > 0 ? { payloads } : {}),
      ...(requires.length > 0 ? { requires } : {}),
    }
  })
  return { routes, manifest: { families } }
}

function startIsolationServer(
  routes: ReadonlyMap<string, { readonly body: Blob | string; readonly contentType: string }>,
): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url)
      const route = routes.get(pathname)
      if (!route) {
        return new Response("Not Found", { status: 404, headers: ISOLATION_HEADERS })
      }
      return new Response(route.body, {
        status: 200,
        headers: {
          ...ISOLATION_HEADERS,
          "Content-Type": route.contentType,
        },
      })
    },
  })
}

export interface BrowserQualificationRunResult {
  readonly engine: FamilyBrowser
  readonly version: string
  readonly playwright: string
  readonly browserBuild?: string
  readonly platform: string
  readonly release: string
  readonly arch: string
  readonly cpu?: string
  readonly bun: string
  readonly workers: {
    readonly created: number
    readonly closed: number
    readonly fs: number
    readonly opfsIo: number
    readonly processOwner: number
    readonly preview1: number
  }
  readonly heapBefore?: unknown
  readonly heapAfter?: unknown
  readonly pageResult: {
    readonly ok: true
    readonly families: readonly string[]
    readonly completed: readonly string[]
    readonly fetchedPrograms: readonly string[]
    readonly observedAssetFetches: readonly string[]
  }
}

async function runQualificationPage(
  page: Page,
  origin: string,
  engine: FamilyBrowser,
): Promise<{
  readonly workers: BrowserQualificationRunResult["workers"]
  readonly heapBefore?: unknown
  readonly heapAfter?: unknown
  readonly pageResult: BrowserQualificationRunResult["pageResult"]
}> {
  const errors: string[] = []
  const workers = { created: 0, closed: 0, fs: 0, opfsIo: 0, processOwner: 0, preview1: 0 }
  page.on("worker", (worker) => {
    workers.created += 1
    if (worker.url().endsWith(FamilyBrowserRoute.FS_WORKER)) workers.fs += 1
    if (worker.url().endsWith(`${FamilyBrowserRoute.FS_WORKER}#opfs-io`)) workers.opfsIo += 1
    if (worker.url().endsWith(FamilyBrowserRoute.PROCESS_OWNER_WORKER)) workers.processOwner += 1
    if (worker.url().endsWith(FamilyBrowserRoute.PREVIEW1_WORKER)) workers.preview1 += 1
    worker.once("close", () => {
      workers.closed += 1
    })
  })
  page.on("pageerror", (error) => errors.push(String(error)))
  page.on("response", (response) => {
    if (!response.ok()) errors.push(`${response.status()} ${response.url()}`)
  })
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })

  const cdp = engine === "chromium" ? await page.context().newCDPSession(page) : undefined
  const heapBefore = cdp ? await cdp.send("Runtime.getHeapUsage") : undefined
  try {
    await navigateTestPage(page, origin, 30_000)
    await page.waitForSelector('body[data-done="true"]', { timeout: 300_000 })
  } catch (error) {
    throw new Error(
      `Browser qualification page did not finish (${String(error)}); page errors: ${JSON.stringify(errors)}`,
      { cause: error },
    )
  }

  const rawText = await page.locator("body").innerText()
  const parsed = JSON.parse(rawText) as
    | BrowserQualificationRunResult["pageResult"]
    | { readonly ok: false; readonly error: string }
  assert.ok(
    parsed && parsed.ok,
    `Browser qualification failed on ${engine}: ${JSON.stringify({ parsed, errors }, null, 2)}`,
  )
  const disposed = await page.locator("body").getAttribute("data-disposed")
  assert.equal(disposed, "true", "Runtime did not report disposed=true")
  assert.deepEqual(errors, [], `Unexpected browser errors on ${engine}: ${JSON.stringify(errors)}`)
  const locks = await page.evaluate(() => navigator.locks.query())
  assert.deepEqual(locks.held, [], "Web Locks survived disposal")
  assert.deepEqual(locks.pending, [], "Pending Web Locks survived disposal")
  const heapAfter = cdp ? await cdp.send("Runtime.getHeapUsage") : undefined
  await cdp?.detach()
  return { workers, heapBefore, heapAfter, pageResult: parsed }
}

async function closeBounded(
  context: BrowserContext | undefined,
  browser: Browser | undefined,
  server: ReturnType<typeof Bun.serve> | undefined,
  scratch: string,
): Promise<void> {
  const failures: unknown[] = []
  if (context) {
    await bounded(context.close(), CLOSE_TIMEOUT_MS, "context close").catch((err: unknown) =>
      failures.push(err),
    )
  }
  if (browser) {
    await bounded(browser.close(), CLOSE_TIMEOUT_MS, "browser close").catch((err: unknown) =>
      failures.push(err),
    )
  }
  if (server) {
    try {
      await server.stop(true)
    } catch (error) {
      failures.push(error)
    }
  }
  rmSync(scratch, { recursive: true, force: true })
  if (failures.length > 0) {
    throw new AggregateError(failures, "Browser qualification teardown failed")
  }
}

export function parseFamilyBrowser(name: string): FamilyBrowser {
  assert.ok(
    name === "chromium" || name === "firefox" || name === "webkit",
    `Unknown browser engine: "${name}"`,
  )
  return name
}

export async function runFamilyBrowserQualification(options: {
  readonly engine: FamilyBrowser
  readonly bundles: readonly VerifiedFamilyBundle[]
  readonly scratchRoot?: string
}): Promise<BrowserQualificationRunResult> {
  assert.ok(options.bundles.length > 0, "Browser qualification requires at least one family bundle")
  const scratchParent =
    options.scratchRoot ?? process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir()
  mkdirSync(scratchParent, { recursive: true })
  const scratch = mkdtempSync(join(scratchParent, `waffle-browser-${options.engine}-`))
  let server: ReturnType<typeof Bun.serve> | undefined
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  try {
    const bundleOut = join(scratch, "bundles")
    mkdirSync(bundleOut, { recursive: true })
    const entryPath = resolve(import.meta.dirname, "family-browser-app.ts")
    const entries: readonly [string, string][] = [
      [FamilyBrowserRoute.APP, entryPath],
      [FamilyBrowserRoute.FS_WORKER, runtimeWorkerPath(RUNTIME_WORKER.FS)],
      [FamilyBrowserRoute.PROCESS_OWNER_WORKER, runtimeWorkerPath(RUNTIME_WORKER.PROCESS_OWNER)],
      [FamilyBrowserRoute.PREVIEW1_WORKER, runtimeWorkerPath(RUNTIME_WORKER.PREVIEW1)],
      [FamilyBrowserRoute.NOTIFICATION_WORKER, runtimeWorkerPath(RUNTIME_WORKER.NOTIFICATION)],
    ]
    const bundled = await Promise.all(
      entries.map(async ([route, path]) => [route, await bundleEntry(bundleOut, path)] as const),
    )
    const { routes, manifest } = buildServedAssetsAndManifest(options.bundles)
    // The bundled loader resolves this sibling lazily when Git first forks.
    routes.set(FamilyBrowserRoute.WAFFLIFY, {
      body: Bun.file(join(runtimeBuildInputs().root, "interrupt", "wafflify.wasm")),
      contentType: MEDIA_TYPES.wasm,
    })
    routes.set("/", { body: SHELL_HTML, contentType: "text/html; charset=utf-8" })
    routes.set(FamilyBrowserRoute.MANIFEST, {
      body: JSON.stringify(manifest),
      contentType: "application/json",
    })
    for (const [routePath, blob] of bundled) {
      routes.set(routePath, { body: blob, contentType: "text/javascript; charset=utf-8" })
    }

    server = startIsolationServer(routes)
    const origin = `http://127.0.0.1:${server.port}`
    const launcher = ENGINES[options.engine]
    if (options.engine === "firefox") {
      const executable = launcher.executablePath()
      assert.ok(
        existsSync(executable),
        `Firefox executable missing at ${executable}. Run bunx playwright install firefox.`,
      )
    }
    browser = await launcher.launch({
      ...PLAYWRIGHT_SIGNALS_OFF,
      headless: true,
      timeout: 30_000,
      downloadsPath: scratch,
      tracesDir: scratch,
    })
    context = await browser.newContext()
    const page = await context.newPage()
    const run = await runQualificationPage(page, origin, options.engine)
    const browserBuild = launcher
      .executablePath()
      .split(sep)
      .find((part) => part.startsWith(`${options.engine}-`))
    return {
      engine: options.engine,
      version: browser.version(),
      playwright: playwrightPkg.version,
      ...(browserBuild
        ? { browserBuild: browserBuild.replace(/^chromium-/, "chromium_headless_shell-") }
        : {}),
      platform: platform(),
      release: release(),
      arch: arch(),
      ...(cpus()[0]?.model ? { cpu: cpus()[0]!.model } : {}),
      bun: Bun.version,
      ...run,
    }
  } finally {
    await closeBounded(context, browser, server, scratch)
  }
}
