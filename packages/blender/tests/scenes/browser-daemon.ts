/**
 * Keeps one hardware browser running Waffle OS and runs Blender in it for launch-blender.py.
 *
 *   bun browser-daemon.ts INSTALL WAFFLE_OS OUTPUT
 *
 * It writes OUTPUT/daemon.json once Blender is in place, and stops when its standard input closes.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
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
import { basename, join, resolve } from "node:path"
import type { BrowserContext, Page } from "playwright"
import { sha256Hex } from "../../../../tools/runtime-bootstrap.ts"

const BASE_FLAGS = ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"]
const GPU_FLAGS: Readonly<Partial<Record<NodeJS.Platform, readonly string[]>>> = {
  darwin: ["--use-angle=metal"],
  linux: ["--enable-features=Vulkan", "--use-angle=vulkan"],
}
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
const DRAW_DECLINED = /gex-wgpu:\s*(?:draw|dispatch) declined/gi

const BOOT_TIMEOUT_MS = 120_000
const PROMPT_TIMEOUT_MS = 15_000
const POLL_MS = 150
const STOP_TIMEOUT_MS = 10_000
/** Bun would close a connection that waits longer than this for a launch to finish. */
const NO_IDLE_TIMEOUT = 0
const FAILED_EXIT = 124
/** macOS tar would otherwise add a file with the extended attributes of each file. */
const TAR_ENV = { ...process.env, COPYFILE_DISABLE: "1" }

interface Filesystem {
  writeFile(path: string, bytes: Uint8Array, options?: { mode: number }): Promise<void>
  readFile(path: string): Promise<Uint8Array>
  readText(path: string): Promise<string | undefined>
  root(path: string): Promise<{
    readdir(path: string): AsyncIterable<readonly { readonly name: Uint8Array }[]>
    close(): Promise<void>
  }>
}

interface ExecRequest {
  readonly argv: readonly string[]
  readonly timeoutMs: number
  /** Host files by guest path. */
  readonly scripts: Readonly<Record<string, string>>
  readonly outputDir: string | null
}

interface SyncRequest {
  readonly hostDir: string
  readonly guestDir: string
}

class CommandTimeout extends Error {}

const [install, waffleOs, output] = process.argv.slice(2).map((path) => resolve(path)) as [
  string,
  string,
  string,
]
// Waffle OS tests against this Playwright, and it selects the browser version.
const { chromium } = createRequire(join(waffleOs, "package.json"))(
  "playwright-core",
) as typeof import("playwright")

const scratch = mkdtempSync(join(tmpdir(), "scenes-"))
const program = join(install, "blender.wasm")
const website = join(waffleOs, "dist")
const rootArchive = join(scratch, "root.tar")
/** Files the page may fetch from /files/<index>. */
const served: string[] = []

const quote = (argument: string) => `'${argument.replaceAll("'", "'\\''")}'`
const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0

/** One digest of a folder's files, by relative path and content. Same as hashing `sha256sum`'s list. */
function hashFolder(directory: string): string {
  const entries = readdirSync(directory, { recursive: true, encoding: "utf8" }).toSorted()
  const files = entries.filter((path) => statSync(join(directory, path)).isFile())
  const lines = files.map((path) => `${sha256Hex(readFileSync(join(directory, path)))}  ${path}\n`)
  return sha256Hex(Buffer.from(lines.join("")))
}

function serveFile(request: Request): Response {
  const path = decodeURIComponent(new URL(request.url).pathname)
  const index = /^\/files\/(\d+)$/.exec(path)?.[1]
  const site = join(website, path === "/" ? "index.html" : path)
  const file = index === undefined ? site : served[Number(index)]!
  if (!existsSync(file)) return new Response(null, { status: 404, headers: ISOLATION_HEADERS })
  return new Response(Bun.file(file), { headers: ISOLATION_HEADERS })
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
  const source = `onmessage = async ({ data }) => postMessage(await (${describe})(data))`
  const worker = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })))
  const answer = new Promise<unknown>((settle, fail) => {
    worker.onmessage = ({ data }) => settle(data)
    worker.onerror = ({ message }) => fail(new Error(message))
  })
  worker.postMessage(limits)
  return { page: await describe(limits), worker: await answer }
}

class Session {
  adapter: Awaited<ReturnType<typeof describeAdapters>> | null = null
  browserVersion = ""
  private context: BrowserContext | null = null
  private page!: Page
  private synced: SyncRequest | null = null
  private console: string[] = []
  private pageErrors: string[] = []
  private crashed = false
  private runs = 0

  constructor(private readonly url: string) {}

  async start(): Promise<void> {
    await this.context?.close().catch(() => undefined)
    this.console = []
    this.pageErrors = []
    this.crashed = false
    const profile = mkdtempSync(join(scratch, "p-"))
    this.context = await chromium.launchPersistentContext(profile, {
      headless: true,
      viewport: { width: 1440, height: 900 },
      args: BASE_FLAGS.concat(GPU_FLAGS[process.platform] ?? []),
    })
    const receipt: unknown = JSON.parse(readFileSync(join(install, "blender.receipt.json"), "utf8"))
    await this.context.addInitScript((prepared) => {
      Object.assign(globalThis, { __WAFFLE_EXTRA_RECEIPTS__: [prepared] })
    }, receipt)
    this.page = this.context.pages()[0] ?? (await this.context.newPage())
    this.page.on("console", (line) => this.console.push(`[${line.type()}] ${line.text()}`))
    this.page.on("pageerror", (error) => this.pageErrors.push(error.message))
    this.page.on("crash", () => {
      this.crashed = true
    })
    await this.page.goto(`${this.url}/?shell=desktop`, { waitUntil: "domcontentloaded" })
    await this.readAdapter()
    await this.waitFor("the first shell prompt", BOOT_TIMEOUT_MS, () => this.atPrompt())
    await this.installBlender()
  }

  private async readAdapter(): Promise<void> {
    const adapter = await this.page.evaluate(describeAdapters, LIMITS)
    assert.ok(adapter.page?.isFallbackAdapter === false, "No hardware WebGPU adapter")
    assert.deepEqual(adapter.worker, adapter.page, "The worker has another adapter")
    this.adapter = adapter
    this.browserVersion = this.context?.browser()?.version() ?? ""
    assert.ok(this.browserVersion, "The browser does not report its version")
  }

  /** Poll the page. It may answer with errors while it loads. */
  private async waitFor(what: string, timeoutMs: number, done: () => Promise<boolean>) {
    const deadline = Date.now() + timeoutMs
    let problem: unknown
    while (Date.now() < deadline) {
      assert.ok(!this.crashed, "The page crashed")
      const ready = await done().catch((error: unknown) => {
        problem = error
        return false
      })
      if (ready) return
      await Bun.sleep(POLL_MS)
    }
    throw new CommandTimeout(`Timed out waiting for ${what}`, { cause: problem })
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

  private async upload(hostPath: string, guestPath: string): Promise<void> {
    const url = `/files/${served.push(hostPath) - 1}`
    await this.withFiles(
      async (files, target) => {
        const response = await fetch(target.url)
        if (!response.ok) throw new Error(`${target.guestPath}: HTTP ${response.status}`)
        const bytes = new Uint8Array(await response.arrayBuffer())
        await files.writeFile(target.guestPath, bytes, { mode: 0o755 })
      },
      { url, guestPath },
    )
  }

  /** Run a script in the guest's shell. Its output goes to files that no earlier script wrote. */
  private async run(script: string, timeoutMs: number) {
    const base = `/tmp/run-${++this.runs}`
    await this.withFiles(
      (files, { path, text }) => files.writeFile(path, new TextEncoder().encode(text)),
      { path: `${base}.sh`, text: script },
    )
    const command = `sh ${base}.sh >${base}.out 2>${base}.err; printf '%d\\n' $? >${base}.rc`
    await this.page.keyboard.type(command)
    await this.page.keyboard.press("Enter")
    let status = ""
    await this.waitFor("a guest command", timeoutMs, async () => {
      status = await this.readGuestText(`${base}.rc`)
      return /^\d+\r?\n$/.test(status)
    })
    const result = { exitCode: Number(status), ...(await this.readRunOutput()) }
    await this.waitFor("the shell prompt", PROMPT_TIMEOUT_MS, () => this.atPrompt())
    return result
  }

  private readGuestText(path: string): Promise<string> {
    return this.withFiles(
      async (files, name) => (await files.readText(name).catch(() => undefined)) ?? "",
      path,
    )
  }

  /** What the last script printed. */
  private async readRunOutput() {
    const stdout = await this.readGuestText(`/tmp/run-${this.runs}.out`)
    const stderr = await this.readGuestText(`/tmp/run-${this.runs}.err`)
    return { stdout, stderr }
  }

  private async runOrFail(script: string): Promise<void> {
    const { exitCode, stderr } = await this.run(script, BOOT_TIMEOUT_MS)
    assert.equal(exitCode, 0, `${script}\n${stderr}`)
  }

  private async installBlender(): Promise<void> {
    await this.upload(program, "/tmp/blender")
    await this.upload(rootArchive, "/tmp/root.tar")
    await this.runOrFail(
      "mkdir -p /tmp/b /tmp/scripts /home/user/.cache && tar -xf /tmp/root.tar -C /tmp/b && rm /tmp/root.tar",
    )
  }

  /** Replace the scenes in the guest with one host directory, without its reference images. */
  async sync(request: SyncRequest): Promise<void> {
    if (this.synced?.hostDir === request.hostDir) return
    const archive = join(scratch, "sync.tar")
    const files = ["--exclude=*_renders", "-cf", archive, "-C", request.hostDir, "."]
    execFileSync("tar", files, { env: TAR_ENV })
    await this.upload(archive, "/tmp/sync.tar")
    const guestDir = quote(request.guestDir)
    await this.runOrFail(
      `rm -rf /tmp/work && mkdir -p ${guestDir} && tar -xf /tmp/sync.tar -C ${guestDir} && rm /tmp/sync.tar`,
    )
    this.synced = request
  }

  private async download(outputDir: string | null): Promise<readonly string[]> {
    if (outputDir === null) return []
    const frames = await this.withFiles(async (files) => {
      const names: string[] = []
      const root = await files.root("/tmp/out")
      for await (const entries of root.readdir(".")) {
        names.push(...entries.map(({ name }) => new TextDecoder().decode(name)))
      }
      await root.close()
      const images = names.filter((name) => name.endsWith(".png"))
      const read = async (name: string) => {
        const bytes = await files.readFile(`/tmp/out/${name}`)
        return { name, base64: bytes.toBase64() }
      }
      return Promise.all(images.map(read))
    }, null)
    mkdirSync(outputDir, { recursive: true })
    return frames.map(({ name, base64 }) => {
      const target = join(outputDir, basename(name))
      writeFileSync(target, Buffer.from(base64, "base64"))
      return target
    })
  }

  async exec(request: ExecRequest) {
    const started = Date.now()
    const consoleStart = this.console.length
    const errorStart = this.pageErrors.length
    const report = (run: { exitCode: number; stdout: string; stderr: string }) => {
      const lines = this.console.slice(consoleStart)
      const pageErrors = this.pageErrors.slice(errorStart)
      const text = [run.stdout, run.stderr].concat(lines, pageErrors).join("\n")
      return {
        ...run,
        wallMs: Date.now() - started,
        webgpuErrors: count(text, WEBGPU_ERROR),
        bindFailed: count(text, BIND_FAILED),
        drawDeclined: count(text, DRAW_DECLINED),
        pageErrors,
        consoleErrors: lines.filter(
          (line) => line.startsWith("[error]") || count(line, WEBGPU_ERROR),
        ),
      }
    }
    try {
      for (const [guestPath, hostPath] of Object.entries(request.scripts)) {
        await this.upload(hostPath, guestPath)
      }
      const script = [
        "rm -rf /tmp/out && mkdir /tmp/out",
        "export BLENDER_SYSTEM_RESOURCES=/tmp/b/usr/share/blender/5.2",
        "export BLENDER_SYSTEM_PYTHON=/tmp/b/usr",
        "export XDG_CACHE_HOME=/home/user/.cache",
        `exec /tmp/blender ${request.argv.map(quote).join(" ")}`,
      ].join("\n")
      const run = await this.run(script, request.timeoutMs)
      const outputFiles = await this.download(request.outputDir)
      return { ...report(run), outputFiles, crashed: false, timedOut: false }
    } catch (error) {
      const timedOut = error instanceof CommandTimeout
      const partial = await this.readRunOutput().catch(() => ({ stdout: "", stderr: "" }))
      const outputFiles = await this.download(request.outputDir).catch(() => [])
      const stderr = `${partial.stderr}\n${String(error)}\n`
      const result = report({ exitCode: FAILED_EXIT, stdout: partial.stdout, stderr })
      await this.restart()
      return { ...result, outputFiles, crashed: !timedOut, timedOut }
    }
  }

  private async restart(): Promise<void> {
    const synced = this.synced
    this.synced = null
    await this.start()
    if (synced) await this.sync(synced)
  }

  async stop(): Promise<void> {
    await this.context?.close()
  }
}

async function main(): Promise<void> {
  process.on("exit", () => rmSync(scratch, { recursive: true, force: true }))
  execFileSync("tar", ["-C", install, "--exclude=usr/bin", "-cf", rootArchive, "usr"], {
    env: TAR_ENV,
  })
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: NO_IDLE_TIMEOUT,
    fetch: serveFile,
  })
  const session = new Session(`http://127.0.0.1:${site.port}`)
  const stop = async () => {
    setTimeout(() => process.exit(1), STOP_TIMEOUT_MS)
    await session.stop()
    process.exit(0)
  }
  process.stdin.on("end", () => void stop()).resume()

  await session.start()
  const control = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: NO_IDLE_TIMEOUT,
    routes: {
      "/sync": async (request) => {
        await session.sync((await request.json()) as SyncRequest)
        return Response.json({})
      },
      "/exec": async (request) =>
        Response.json(await session.exec((await request.json()) as ExecRequest)),
    },
  })
  const state = {
    port: control.port,
    blenderSha256: sha256Hex(readFileSync(program)),
    waffleOsSha256: hashFolder(website),
    adapter: session.adapter,
    browserVersion: session.browserVersion,
  }
  const partial = join(output, "daemon.tmp")
  writeFileSync(partial, JSON.stringify(state, null, 2))
  renameSync(partial, join(output, "daemon.json"))
}

// The servers and standard input would keep a failed start alive.
await main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
