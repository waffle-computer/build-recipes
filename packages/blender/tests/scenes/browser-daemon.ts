/**
 * Keeps one hardware browser running Waffle OS and runs Blender in it for launch-blender.py.
 *
 *   bun browser-daemon.ts INSTALL WAFFLE_OS BLENDER_SOURCE CATEGORY OUTPUT
 *
 * It reads its inputs once and serves and hashes those bytes. OUTPUT/daemon.json appears when
 * Blender is in place. The daemon exits when its standard input closes, when the browser stops, or
 * when a launch is abandoned. Without its answer to /launches the run has no result.
 */
import assert from "node:assert/strict"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import type { BrowserContext, Page } from "playwright"
import { sha256Hex } from "../../../../tools/runtime-bootstrap.ts"
import {
  chromiumWebGpuLaunchOptions,
  waitForWebGpuAdapter,
  WEBGPU_ADAPTER_MODE,
} from "../../../webgpu-sdk/tests/chromium-webgpu-adapter.ts"
import { BLENDER_INSTALL } from "../../scripts/install.ts"

/** The limits the summary records for the page's and the worker's adapter. */
const LIMITS = [
  "maxBufferSize",
  "maxStorageBufferBindingSize",
  "maxTextureDimension2D",
  "maxComputeWorkgroupStorageSize",
  "maxComputeInvocationsPerWorkgroup",
  "maxStorageBuffersPerShaderStage",
  "maxColorAttachments",
  "maxBindGroups",
]
const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
}

const SHELL_PROMPT = /~ \$$/
const FIRST_TERMINAL = "terminal-1"
const SESSION_MODULE = "/assets/browser-(?!workspace-disk-)"
const DESKTOP_MODULE = "/assets/desktop-.*\\.js$"
const WEBGPU_ERROR = /WebGPU error|Validation Error|wgpu.*error/gi
const BIND_FAILED = /bind=failed/gi
const DRAW_DECLINED = /wink-gl: warning: (?:draw|dispatch) declined/gi

const PROGRAM_URL = "guest/blender"
const FILES_URL = "guest/files.tar"
const SCRIPT_FLAGS = ["-P", "--python"]
const OUTPUT_FLAGS = ["-o", "--render-output"]
const FRAME = /^tmp_(.+)0001\.png$/

const START_TIMEOUT_MS = 180_000
const LAUNCH_TIMEOUT_MS = 480_000
/** For what a timed-out guest left behind, and for closing its browser. */
const CLEANUP_TIMEOUT_MS = 10_000
const POLL_MS = 150
const TIMED_OUT_EXIT = 124
/** Bun would close a connection that waits longer than this for a launch to finish. */
const NO_IDLE_TIMEOUT = 0

type Files = ReadonlyMap<string, Uint8Array<ArrayBuffer>>

interface Filesystem {
  writeFile(path: string, bytes: Uint8Array, options?: { mode: number }): Promise<void>
  readFile(path: string): Promise<Uint8Array>
  readText(path: string): Promise<string | undefined>
  root(path: string): Promise<{
    readdir(path: string): AsyncIterable<readonly { readonly name: Uint8Array }[]>
    close(): Promise<void>
  }>
}

interface GuestRun {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly frames: Files
}

class Expired extends Error {}

const [install, waffleOs, source, category, output] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
]
// Waffle OS tests against this Playwright, and it selects the browser version.
const { chromium } = createRequire(resolve(waffleOs, "package.json"))(
  "playwright-core",
) as typeof import("playwright")

const quote = (argument: string) => `'${argument.replaceAll("'", "'\\''")}'`
const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0

function stop(reason: string): never {
  console.error(reason)
  process.exit(1)
}

function readTree(directory: string, wanted: (path: string) => boolean = () => true): Files {
  const paths = readdirSync(directory, { recursive: true, encoding: "utf8" }).toSorted()
  const files = paths.filter((path) => wanted(path) && statSync(join(directory, path)).isFile())
  return new Map(files.map((path) => [path, readFileSync(join(directory, path))]))
}

/** One digest of a folder's files: the hash of the list `sha256sum` prints for them. */
function hashFiles(files: Files): string {
  const lines = Array.from(files, ([path, bytes]) => `${sha256Hex(bytes)}  ${path}\n`)
  return sha256Hex(Buffer.from(lines.join("")))
}

/** Reject after `ms`, also when `work` never settles or settles late. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  const started = Date.now()
  const expired = Promise.withResolvers<never>()
  const expiry = new Expired(`No answer after ${ms} ms`)
  const timer = setTimeout(() => expired.reject(expiry), ms)
  try {
    const result = await Promise.race([work, expired.promise])
    if (Date.now() - started > ms) throw expiry
    return result
  } finally {
    clearTimeout(timer)
  }
}

/** Runs in the page. */
async function describeAdapters(limits: readonly string[]) {
  async function describe(names: readonly string[]) {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" })
    if (!adapter) return null
    const { vendor, architecture, device, description, isFallbackAdapter } = adapter.info
    return {
      vendor,
      architecture,
      device,
      description,
      isFallbackAdapter,
      features: Array.from(adapter.features).toSorted(),
      limits: Object.fromEntries(
        names.map((limit) => [limit, Number(adapter.limits[limit as keyof GPUSupportedLimits])]),
      ),
    }
  }
  const text = `onmessage = async ({ data }) => postMessage(await (${describe})(data))`
  const worker = new Worker(URL.createObjectURL(new Blob([text], { type: "text/javascript" })))
  const answer = new Promise<unknown>((settle, fail) => {
    worker.onmessage = ({ data }) => settle(data)
    worker.onerror = ({ message }) => fail(new Error(message))
  })
  worker.postMessage(limits)
  return { page: await describe(limits), worker: await answer }
}

/** A browser with Waffle OS and Blender in it. If it stops by itself, so does the daemon. */
class Session {
  adapter: Awaited<ReturnType<typeof describeAdapters>> | null = null
  browserVersion = ""
  private console: string[] = []
  private pageErrors: string[] = []
  private closed = false
  private runs = 0

  private constructor(
    private readonly context: BrowserContext,
    private readonly page: Page,
    private readonly url: string,
  ) {
    context.on("close", () => stop("The browser closed"))
    page.on("crash", () => stop("The page crashed"))
    page.on("console", (line) => this.console.push(`[${line.type()}] ${line.text()}`))
    page.on("pageerror", (error) => this.pageErrors.push(error.message))
  }

  static async open(url: string, receipt: unknown, profile: string): Promise<Session> {
    const options = chromiumWebGpuLaunchOptions(WEBGPU_ADAPTER_MODE.HARDWARE)
    const viewport = { width: 1440, height: 900 }
    const context = await chromium.launchPersistentContext(profile, { ...options, viewport })
    await context.addInitScript((prepared) => {
      Object.assign(globalThis, { __WAFFLE_EXTRA_RECEIPTS__: [prepared] })
    }, receipt)
    const session = new Session(context, context.pages()[0] ?? (await context.newPage()), url)
    await session.start()
    return session
  }

  private async start(): Promise<void> {
    await this.page.goto(`${this.url}/?shell=desktop`, { waitUntil: "domcontentloaded" })
    await waitForWebGpuAdapter(this.page)
    const adapter = await this.page.evaluate(describeAdapters, LIMITS)
    assert.ok(adapter.page?.isFallbackAdapter === false, "No hardware WebGPU adapter")
    assert.deepEqual(adapter.worker, adapter.page, "The worker has another adapter")
    this.adapter = adapter
    this.browserVersion = this.context.browser()?.version() ?? ""
    assert.ok(this.browserVersion, "The browser does not report its version")

    await this.waitUntil(() => this.atPrompt())
    await this.upload(PROGRAM_URL, "/tmp/blender")
    await this.upload(FILES_URL, "/tmp/files.tar")
    const unpack = "mkdir -p /home/user/.cache && tar -xf /tmp/files.tar -C /tmp"
    const { exitCode, stderr } = await this.run(`${unpack} && rm /tmp/files.tar`)
    assert.equal(exitCode, 0, stderr)
  }

  /** Poll the page, which may answer with errors while it loads. The caller sets the deadline. */
  private async waitUntil(done: () => Promise<boolean>): Promise<void> {
    while (!this.closed && !(await done().catch(() => false))) await Bun.sleep(POLL_MS)
  }

  /** The desktop has focus and its shell waits for a command. */
  private async atPrompt(): Promise<boolean> {
    const screen = await this.page.evaluate(async (pattern) => {
      const entries = performance.getEntriesByType("resource")
      const url = entries.find(({ name }) => new RegExp(pattern).test(name))?.name
      if (!url) return null
      const desktop = (await import(url)) as {
        visibleLines(): readonly string[]
        desktopSnapshot(): { readonly focusedId: string | null }
      }
      const text = desktop.visibleLines().join("\n").trimEnd()
      return { text, focused: desktop.desktopSnapshot().focusedId }
    }, DESKTOP_MODULE)
    return screen?.focused === FIRST_TERMINAL && SHELL_PROMPT.test(screen.text)
  }

  /** Run `action` in the page with the guest's filesystem. */
  private async withFiles<Argument, Result>(
    action: (files: Filesystem, argument: Argument) => Promise<Result>,
    argument: Argument,
  ): Promise<Result> {
    const files = await this.page.evaluateHandle(async (pattern) => {
      const entries = performance.getEntriesByType("resource")
      const url = entries.find(({ name }) => new RegExp(pattern).test(name))?.name
      if (!url) throw new Error("The session module did not load")
      const { session } = (await import(url)) as {
        session: { runtime: { filesystem: unknown } }
      }
      return session.runtime.filesystem
    }, SESSION_MODULE)
    try {
      return await files.evaluate(
        action as (files: unknown, argument: unknown) => Promise<Result>,
        argument,
      )
    } finally {
      await files.dispose()
    }
  }

  private upload(path: string, guestPath: string): Promise<void> {
    return this.withFiles(
      async (files, target) => {
        const response = await fetch(target.url)
        if (!response.ok) throw new Error(`${target.guestPath}: HTTP ${response.status}`)
        const bytes = new Uint8Array(await response.arrayBuffer())
        await files.writeFile(target.guestPath, bytes, { mode: 0o755 })
      },
      { url: `${this.url}/${path}`, guestPath },
    )
  }

  /** Run a script in the guest's shell. Its output goes to files that no earlier script wrote. */
  private async run(script: string) {
    const base = `/tmp/run-${++this.runs}`
    await this.withFiles(
      (files, { path, text }) => files.writeFile(path, new TextEncoder().encode(text)),
      { path: `${base}.sh`, text: script },
    )
    const command = `sh ${base}.sh >${base}.out 2>${base}.err; printf '%d\\n' $? >${base}.rc`
    await this.page.keyboard.type(command)
    await this.page.keyboard.press("Enter")
    await this.waitUntil(async () => /^\d+\r?\n$/.test(await this.readText(`${base}.rc`)))
    await this.waitUntil(() => this.atPrompt())
    return this.readRun()
  }

  private readText(path: string): Promise<string> {
    return this.withFiles(
      async (files, name) => (await files.readText(name).catch(() => undefined)) ?? "",
      path,
    )
  }

  private async readRun() {
    const base = `/tmp/run-${this.runs}`
    const status = await this.readText(`${base}.rc`)
    const stdout = await this.readText(`${base}.out`)
    const stderr = await this.readText(`${base}.err`)
    return { exitCode: status ? Number(status) : TIMED_OUT_EXIT, stdout, stderr }
  }

  private async readFrames(): Promise<Files> {
    const frames = await this.withFiles(async (files) => {
      const names: string[] = []
      const root = await files.root("/tmp/out")
      for await (const entries of root.readdir(".")) {
        names.push(...entries.map(({ name }) => new TextDecoder().decode(name)))
      }
      await root.close()
      const images = names.filter((name) => name.endsWith(".png"))
      return Promise.all(
        images.map(async (name) => {
          const bytes = await files.readFile(`/tmp/out/${name}`)
          return { name, base64: bytes.toBase64() }
        }),
      )
    }, null)
    // Blender opens a frame before it renders. Its script also takes an empty file for a missing one.
    const written = frames.filter(({ base64 }) => base64 !== "")
    return new Map(written.map(({ name, base64 }) => [name, Buffer.from(base64, "base64")]))
  }

  async runBlender(argv: readonly string[]): Promise<GuestRun> {
    const { root, environment } = BLENDER_INSTALL
    const exports = Object.entries(environment).map(
      ([name, path]) => `export ${name}=/tmp/b/${relative(root, path)}`,
    )
    const script = ["rm -rf /tmp/out && mkdir /tmp/out"].concat(
      exports,
      "export XDG_CACHE_HOME=/home/user/.cache",
      `exec /tmp/blender ${argv.map(quote).join(" ")}`,
    )
    const run = await this.run(script.join("\n"))
    return { ...run, frames: await this.readFrames() }
  }

  /** What the last launch printed and rendered, although it did not finish. */
  async readResult(): Promise<GuestRun> {
    return { ...(await this.readRun()), frames: await this.readFrames() }
  }

  /** The browser's messages since the last call. */
  takeMessages() {
    const messages = { console: this.console, pageErrors: this.pageErrors }
    this.console = []
    this.pageErrors = []
    return messages
  }

  async close(): Promise<void> {
    this.closed = true
    this.context.removeAllListeners("close")
    this.page.removeAllListeners("crash")
    await within(CLEANUP_TIMEOUT_MS, this.context.close()).catch(() => undefined)
  }
}

const scenes = resolve(source, "tests/files/render", category)

/** Rewrite the host paths in Blender's arguments to where the guest has the files. */
function translate(argv: readonly string[]) {
  const blends = argv.filter((argument) => argument.endsWith(".blend"))
  const prefixes = argv.filter((_, index) => OUTPUT_FLAGS.includes(argv[index - 1] ?? ""))
  const guestArgv = argv.map((argument, index) => {
    const flag = argv[index - 1] ?? ""
    if (SCRIPT_FLAGS.includes(flag)) return `/tmp/scripts/${basename(argument)}`
    if (OUTPUT_FLAGS.includes(flag)) return `/tmp/out/${basename(argument)}`
    if (blends.includes(argument)) return `/tmp/work/${category}/${relative(scenes, argument)}`
    return argument
  })
  const directory = prefixes[0] === undefined ? output : dirname(prefixes[0])
  return { guestArgv, directory, blends: blends.map((blend) => basename(blend)) }
}

const place = (files: Files, prefix: string) =>
  Array.from(files, ([path, bytes]) => [`${prefix}/${path}`, bytes] as const)

/** Read everything the page and the guest get, and hash what was read. */
async function readInputs() {
  const program = readFileSync(join(install, BLENDER_INSTALL.program))
  const receipt = readFileSync(join(install, BLENDER_INSTALL.receipt))
  const resources = readTree(join(install, "usr"), (path) => !path.startsWith("bin/"))
  const site = readTree(join(waffleOs, "dist"))
  const inputs = readTree(scenes, (path) => !path.includes("_renders/"))
  const scripts = new Map(
    ["eevee_render_tests.py", "modules/gpu_info.py"].map((path) => [
      basename(path),
      readFileSync(join(source, "tests/python", path)),
    ]),
  )
  const unpacked = place(resources, "b/usr").concat(
    place(inputs, `work/${category}`),
    place(scripts, "scripts"),
  )
  const archive = await new Bun.Archive(Object.fromEntries(unpacked)).bytes()
  const builds = {
    guestSha256: sha256Hex(program),
    resourcesSha256: hashFiles(new Map(resources).set("receipt", receipt)),
    waffleOsSha256: hashFiles(site),
  }
  const served = new Map(site).set(PROGRAM_URL, program).set(FILES_URL, archive)
  return { builds, served, receipt: JSON.parse(receipt.toString()) as unknown }
}

function serve(files: Files): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: NO_IDLE_TIMEOUT,
    fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname).slice(1) || "index.html"
      const bytes = files.get(path)
      if (!bytes) return new Response(null, { status: 404, headers: ISOLATION_HEADERS })
      const headers = { ...ISOLATION_HEADERS, "Content-Type": Bun.file(path).type }
      return new Response(bytes, { headers })
    },
  })
  return `http://127.0.0.1:${server.port}`
}

/** What a launch leaves at its deadline. Blender's script keeps the scenes that finished. */
async function readTimedOut(session: Session): Promise<GuestRun> {
  const nothing = { stdout: "", stderr: "", frames: new Map() }
  const left = await within(CLEANUP_TIMEOUT_MS, session.readResult()).catch(() => nothing)
  return { ...left, exitCode: TIMED_OUT_EXIT }
}

/** Runs one launch at a time and keeps what each returned. */
class Launcher {
  readonly launches: object[] = []

  constructor(
    private session: Session | null,
    private readonly openSession: () => Promise<Session>,
  ) {}

  async launch(argv: readonly string[]) {
    const { guestArgv, directory, blends } = translate(argv)
    const session = (this.session ??= await this.openSession())
    const started = Date.now()
    const finished = await within(LAUNCH_TIMEOUT_MS, session.runBlender(guestArgv)).catch(
      (error: unknown) => {
        if (error instanceof Expired) return null
        throw error
      },
    )
    const wallMs = Date.now() - started
    const run = finished ?? (await readTimedOut(session))
    const messages = session.takeMessages()
    if (!finished) {
      this.session = null
      await session.close()
    }
    mkdirSync(directory, { recursive: true })
    for (const [name, bytes] of run.frames) writeFileSync(join(directory, name), bytes)
    this.record(run, messages, blends, { wallMs, timedOut: !finished })
    return { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr }
  }

  private record(
    run: GuestRun,
    messages: ReturnType<Session["takeMessages"]>,
    blends: readonly string[],
    timing: { readonly wallMs: number; readonly timedOut: boolean },
  ): void {
    const printed = [run.stdout, run.stderr].concat(messages.pageErrors)
    const errors = messages.console.filter(
      (line) => line.startsWith("[error]") || count(line, WEBGPU_ERROR),
    )
    const log = join(output, `${this.launches.length}-${blends[0] ?? "gpu-info"}.log`)
    writeFileSync(log, printed.concat(errors).join("\n"))
    const text = printed.concat(messages.console).join("\n")
    const frames = Array.from(run.frames, ([name, bytes]) => [
      FRAME.exec(name)?.[1] ?? name,
      sha256Hex(bytes),
    ])
    this.launches.push({
      category: blends.length > 0 ? category : null,
      blends,
      exitCode: run.exitCode,
      ...timing,
      webgpuErrors: count(text, WEBGPU_ERROR),
      bindFailed: count(text, BIND_FAILED),
      drawDeclined: count(text, DRAW_DECLINED),
      pageErrorCount: messages.pageErrors.length,
      consoleErrorCount: errors.length,
      outputFiles: Array.from(run.frames.keys()),
      crashed: false,
      frames: Object.fromEntries(frames),
    })
  }
}

/** A launch that never finishes, for whatever reason, ends the daemon and so the run. */
function answerLaunches(launcher: Launcher): number | undefined {
  let launching = false
  const control = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: NO_IDLE_TIMEOUT,
    routes: {
      "/launch": async (request) => {
        if (launching) stop("A launch began before the last one finished")
        launching = true
        request.signal.addEventListener("abort", () => {
          if (launching) stop("A launch was abandoned")
        })
        const argv = (await request.json()) as string[]
        const result = await launcher.launch(argv).catch((error) => stop(Bun.inspect(error)))
        launching = false
        return Response.json(result)
      },
      "/launches": () => {
        if (launching) stop("A launch has not finished")
        return Response.json(launcher.launches)
      },
    },
  })
  return control.port
}

async function main(): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "scenes-"))
  process.on("exit", () => rmSync(scratch, { recursive: true, force: true }))
  process.stdin.on("end", () => process.exit(0)).resume()

  const { builds, served, receipt } = await readInputs()
  const url = serve(served)
  const openSession = () =>
    within(START_TIMEOUT_MS, Session.open(url, receipt, mkdtempSync(join(scratch, "p-"))))
  const session = await openSession()
  const { adapter, browserVersion } = session
  const reopenSession = async () => {
    const next = await openSession()
    const changed = "The new browser has another adapter or version"
    assert.deepEqual([next.adapter, next.browserVersion], [adapter, browserVersion], changed)
    return next
  }
  const port = answerLaunches(new Launcher(session, reopenSession))
  const state = { port, ...builds, adapter, browserVersion }
  writeFileSync(join(output, "daemon.tmp"), JSON.stringify(state, null, 2))
  renameSync(join(output, "daemon.tmp"), join(output, "daemon.json"))
}

// The servers and standard input would keep a failed start alive.
await main().catch((error: unknown) => stop(Bun.inspect(error)))
