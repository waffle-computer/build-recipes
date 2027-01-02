import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { checkOrigin, relayConfig, relayRoutes } from "./route.ts"

const SECRET_BYTES = 32
const START_MS = 15000
// The relay gives streams five seconds to close and logs two seconds to drain.
const STOP_MS = 8000
const SETPRIV = "/usr/bin/setpriv"
const EPHEMERAL = 0
const MAX_PORT = 65535
const MAX_READY_LINE = 4096
const LF = 10

export interface StartRelayOptions {
  executable: string
  origin: string
  /** Cancels startup. After startup, use dispose. */
  signal?: AbortSignal
}

/** Older util-linux builds lack the parent-death option. */
export function supportsParentDeath(path: string) {
  if (process.platform !== "linux") return false
  try {
    const result = Bun.spawnSync([path, "--help"], {
      env: { LC_ALL: "C" },
      stderr: "ignore",
      timeout: 1000,
    })
    return result.success && result.stdout.toString().includes("--pdeathsig")
  } catch {
    return false
  }
}

function launch(executable: string, secret: string, config: string) {
  const command = [resolve(executable), "serve", "--config", config]
  // setpriv execs the relay in place. Linux then stops it even if the owner is killed.
  const cmd = supportsParentDeath(SETPRIV)
    ? [SETPRIV, "--pdeathsig", "KILL", "--"].concat(command)
    : command
  return Bun.spawn(cmd, {
    env: { WAFFLE_RELAY_TOKEN_SECRET: secret },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  })
}
type Child = ReturnType<typeof launch>

function listenPort(line: string): number {
  const ready = JSON.parse(line)
  const port = ready.listen?.port
  if (
    ready.event !== "ready" ||
    ready.listen?.host !== "127.0.0.1" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > MAX_PORT
  )
    throw new Error("Invalid relay address.")
  return port
}

/** The first line reports the bound port. Drain the rest without collecting it. */
function readPort(child: Child) {
  const ready = Promise.withResolvers<number>()
  let pending = true,
    line = ""
  const decoder = new TextDecoder()
  const sink = new WritableStream<Uint8Array>({
    write(bytes) {
      if (!pending) return
      const end = bytes.indexOf(LF)
      line += decoder.decode(end < 0 ? bytes : bytes.subarray(0, end), { stream: end < 0 })
      if (line.length > MAX_READY_LINE) throw new Error("Invalid relay response.")
      if (end < 0) return
      pending = false
      ready.resolve(listenPort(line))
      line = ""
    },
  })
  void child.stdout.pipeTo(sink).catch(() => ready.reject(new Error("Invalid relay response.")))
  return ready.promise
}

async function verify(child: Child, signal: AbortSignal, checking: () => void) {
  const port = await readPort(child)
  checking()
  const reply = await fetch("http://127.0.0.1:" + port + "/readyz", { signal, redirect: "error" })
  if (!reply.ok || (await reply.json()).ok !== true) throw new Error("Relay is not ready.")
  return port
}

function hasExited(child: Child) {
  return child.exitCode !== null || child.signalCode !== null
}

async function stop(child: Child) {
  if (hasExited(child)) return
  const timer = setTimeout(() => child.kill("SIGKILL"), STOP_MS)
  try {
    child.kill("SIGTERM")
    await child.exited
  } finally {
    clearTimeout(timer)
  }
}

async function waitForRelay(child: Child, checking: () => void, signal?: AbortSignal) {
  const cancelled = Promise.withResolvers<never>()
  const abort = () => cancelled.reject(new Error("Relay startup cancelled."))
  const timer = setTimeout(abort, START_MS)
  const check = new AbortController()
  signal?.addEventListener("abort", abort, { once: true })
  try {
    const ended = child.exited.then(() => {
      throw new Error("Relay exited during startup.")
    })
    return await Promise.race([verify(child, check.signal, checking), ended, cancelled.promise])
  } finally {
    check.abort()
    clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
  }
}

const STAGE = {
  config: "creating the configuration",
  launch: "launching the executable",
  ready: "waiting for the ready event",
  probe: "checking /readyz",
  cleanup: "removing the configuration",
} as const

async function boot({ executable, signal }: StartRelayOptions, secret: string) {
  let stage: (typeof STAGE)[keyof typeof STAGE] = STAGE.config
  let child: Child | undefined
  try {
    const dir = mkdtempSync(join(tmpdir(), "codex-relay-"))
    try {
      const config = join(dir, "relay.json")
      writeFileSync(config, JSON.stringify(relayConfig(EPHEMERAL)), { mode: 0o600, flag: "wx" })
      stage = STAGE.launch
      accessSync(executable, constants.X_OK)
      child = launch(executable, secret, config)
      stage = STAGE.ready
      const port = await waitForRelay(
        child,
        () => {
          stage = STAGE.probe
        },
        signal,
      )
      stage = STAGE.cleanup
      return { child, port }
    } finally {
      // The relay reads the file only once.
      rmSync(dir, { recursive: true, force: true })
    }
  } catch {
    const code = child && hasExited(child) ? ` (exit code ${await child.exited})` : ""
    if (child) await stop(child)
    const reason = signal?.aborted ? "cancelled" : "failed"
    throw new Error(`Relay startup ${reason} while ${stage}${code}.`)
  }
}

export async function startRelay(options: StartRelayOptions) {
  const { origin, signal } = options
  checkOrigin(origin)
  if (signal?.aborted) throw new Error("Relay startup cancelled.")
  const secret = crypto.getRandomValues(new Uint8Array(SECRET_BYTES)).toBase64()
  const { child, port } = await boot(options, secret)
  const routes = relayRoutes({ port, secret, origin })
  let closing: Promise<void> | undefined
  const exited = child.exited.then((code) => {
    routes.dispose()
    return { code, expected: closing !== undefined }
  })
  function dispose() {
    if (!closing) {
      routes.dispose()
      closing = stop(child)
    }
    return closing
  }
  return { port, handle: routes.handle, websocket: routes.websocket, exited, dispose }
}
