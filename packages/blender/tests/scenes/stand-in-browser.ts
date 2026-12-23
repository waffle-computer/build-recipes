/**
 * Stands in for playwright-core in scenes.test.ts, so the real daemon runs without a browser. Page
 * functions run in the daemon's process on fakes of Waffle OS, its shell and WebGPU. Blender
 * "renders" by copying recorded frames.
 */
import { EventEmitter } from "node:events"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

/**
 * What goes wrong when Blender starts on a scene, or on "gpu_info" for the first probe: the page
 * crashes, it stops answering, it answers after the deadline, Blender never finishes, or it exits.
 */
export type Fault = "crash" | "stall" | "late" | "wait" | "exit"

interface Gpu {
  readonly vendor: string
  readonly architecture: string
}

export interface Replay {
  readonly gpu: Gpu
  /** Holds <category>/<scene>.png. A scene without a file renders no frame. */
  readonly frames: string
  /** What Blender prints each time it starts. */
  readonly printed?: string
  readonly fault?: { readonly at: string; readonly kind: Fault }
  /** What the browser that replaces a stalled one has instead. */
  readonly reopened?: { readonly gpu?: Gpu; readonly version?: string }
  /** Files that something else overwrites while the browser starts, or while scenes render. */
  readonly whileStarting?: readonly string[]
  readonly whileRendering?: readonly string[]
}

const LAUNCH_TIMEOUT_MS = 480_000

const replay = JSON.parse(readFileSync(process.env.REPLAY!, "utf8")) as Replay
const guest = new Map<string, Uint8Array>()
const text = (value: string) => new TextEncoder().encode(value)
const never = new Promise<never>(() => undefined)
const faults = new Set<string>()
let stalled = false

const overwrite = (paths: readonly string[] = []) => {
  for (const path of paths) writeFileSync(path, "overwritten")
}

// When the page stalls, the deadline of the launch and the time to clean up pass at once.
const startTimer = globalThis.setTimeout
let expireLaunch = () => undefined as void
Object.assign(globalThis, {
  setTimeout(done: () => void, ms?: number) {
    if (ms === LAUNCH_TIMEOUT_MS) expireLaunch = done
    return startTimer(done, stalled ? 0 : ms)
  },
})

let browser = { gpu: replay.gpu, version: "161.0.8219.4" }
const requestAdapter = async () => ({
  info: { ...browser.gpu, device: "", description: "", isFallbackAdapter: false },
  features: new Set<string>(),
  limits: {},
})
Object.assign(navigator, { gpu: { requestAdapter } })

/** Runs the text it is given, like the real one, but in this thread. */
class InlineWorker {
  onmessage: (event: { data: unknown }) => void = () => undefined
  private readonly text: Promise<string>
  constructor(url: string) {
    this.text = fetch(url).then((response) => response.text())
  }
  async postMessage(data: unknown) {
    const scope = `let onmessage; ${await this.text}; return onmessage`
    const reply = (answer: unknown) => this.onmessage({ data: answer })
    await new Function("postMessage", scope)(reply)({ data })
  }
}
Object.assign(globalThis, { Worker: InlineWorker })

const waffleOs = {
  visibleLines: () => ["~ $"],
  desktopSnapshot: () => ({ focusedId: "terminal-1" }),
  session: {
    runtime: {
      filesystem: {
        writeFile: async (path: string, bytes: Uint8Array) => void guest.set(path, bytes),
        readFile: async (path: string) => guest.get(path)!,
        readText: async (path: string) => {
          const bytes = guest.get(path)
          return bytes && new TextDecoder().decode(bytes)
        },
        root: async (directory: string) => ({
          async *readdir() {
            const paths = Array.from(guest.keys()).filter((path) => dirname(path) === directory)
            yield paths.map((path) => ({ name: text(basename(path)) }))
          },
          close: async () => undefined,
        }),
      },
    },
  },
}
/** The daemon finds Waffle OS's modules by the URLs the page loaded. */
const modules = ["browser-1.js", "desktop-1.js"].map((name) => {
  const path = join(dirname(process.env.REPLAY!), "assets", name)
  return { name: Bun.pathToFileURL(path).href }
})
Object.assign(globalThis, { standIn: waffleOs })
Object.assign(performance, { getEntriesByType: () => modules })

/** Playwright sends a function's text to the page, so it cannot use what surrounds it. */
const detach = (action: unknown) => new Function(`return (${String(action)})`)() as typeof action

class Page extends EventEmitter {
  private typed = ""
  private exitCode = 0
  readonly keyboard = {
    type: async (typed: string) => void (this.typed = typed),
    press: async () => this.runScript(/^sh (\S+)\.sh/.exec(this.typed)![1]!),
  }

  goto = async () => undefined

  evaluate = async (action: (argument: unknown) => unknown, argument: unknown) =>
    stalled ? never : (detach(action) as typeof action)(argument)

  evaluateHandle = async (action: (argument: unknown) => unknown, argument: unknown) => {
    const handle = await this.evaluate(action, argument)
    return {
      evaluate: (use: (handle: unknown, argument: unknown) => unknown, used: unknown) =>
        stalled ? never : (detach(use) as typeof use)(handle, used),
      dispose: async () => undefined,
    }
  }

  private runScript(base: string) {
    const script = new TextDecoder().decode(guest.get(`${base}.sh`))
    const argv = Array.from(script.matchAll(/'([^']*)'/g), ([, argument]) => argument!)
    writeFileSync(`${process.env.REPLAY}.program`, guest.get("/tmp/blender")!)
    this.exitCode = 0
    const finished = !script.includes("exec /tmp/blender") || this.runBlender(argv)
    const crash = this.exitCode ? "Error: Crash running Blender (code 1)\n" : ""
    guest.set(`${base}.out`, text(`${replay.printed ?? ""}${crash}`))
    if (finished || this.exitCode) guest.set(`${base}.rc`, text(`${this.exitCode}\n`))
  }

  /** False if Blender does not get through its arguments. */
  private runBlender(argv: readonly string[]): boolean {
    for (const path of guest.keys()) if (path.startsWith("/tmp/out/")) guest.delete(path)
    const files = argv.filter((argument) => /\.blend$|gpu_info\.py$/.test(argument))
    return files.every((file) => {
      const name = basename(file).replace(/\.\w+$/, "")
      if (!file.endsWith(".py")) this.render(basename(dirname(file)), name)
      return !this.fail(name)
    })
  }

  private render(category: string, scene: string) {
    if (replay.fault?.at === scene && !faults.has(scene)) return
    const recorded = join(replay.frames, category, `${scene}.png`)
    overwrite(replay.whileRendering)
    if (existsSync(recorded)) guest.set(`/tmp/out/tmp_${scene}0001.png`, readFileSync(recorded))
  }

  private fail(name: string): boolean {
    if (replay.fault?.at !== name || faults.has(name)) return false
    faults.add(name)
    const { kind } = replay.fault
    writeFileSync(`${process.env.REPLAY}.fault`, "")
    if (kind === "crash") this.emit("crash")
    if (kind === "exit") this.exitCode = 1
    if (kind === "stall") {
      stalled = true
      expireLaunch()
    }
    if (kind !== "late") return true
    const now = Date.now
    Date.now = () => now() + LAUNCH_TIMEOUT_MS + 1000
    return false
  }
}

export const chromium = {
  async launchPersistentContext() {
    stalled = false
    guest.clear()
    if (faults.size > 0) browser = { ...browser, ...replay.reopened }
    overwrite(replay.whileStarting)
    writeFileSync(`${process.env.REPLAY}.browsers`, "opened\n", { flag: "a" })
    const page = new Page()
    return Object.assign(new EventEmitter(), {
      addInitScript: async () => undefined,
      pages: () => [page],
      browser: () => ({ version: () => browser.version }),
      close: async () => undefined,
    })
  },
}
