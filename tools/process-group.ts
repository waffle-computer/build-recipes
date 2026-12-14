import { spawn, spawnSync } from "node:child_process"
import { resolve } from "node:path"

export const TERMINATION_REASON = {
  TIMEOUT: "timeout",
  ABORT: "abort",
} as const

export type TerminationReason = (typeof TERMINATION_REASON)[keyof typeof TERMINATION_REASON]

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_KILL_GRACE_MS = 1_000
const REAP_POLL_MS = 25
const SIGKILL_WAIT_CAP_MS = 5_000
const SUPERVISOR_SCRIPT = resolve(import.meta.dirname, "process-group-supervisor.ts")

export type ProcessGroupResult = {
  readonly stdout: string
  readonly stderr: string
}

export type ProcessGroupAsyncOptions = {
  readonly timeoutMs?: number
  readonly killGraceMs?: number
  readonly signal?: AbortSignal
}

export type ProcessGroupSyncOptions = {
  readonly timeoutMs?: number
  readonly killGraceMs?: number
  readonly signal?: AbortSignal
  readonly cancelFile?: string
}

export type SupervisorPayload = {
  readonly executablePath: string
  readonly args: readonly string[]
  readonly timeoutMs: number
  readonly killGraceMs: number
  readonly cancelFile?: string
}

export const SUPERVISOR_STATUS = {
  OK: "ok",
  TIMEOUT: "timeout",
  ABORT: "abort",
  EXIT: "exit",
  ERROR: "error",
} as const

export type SupervisorOutput =
  | {
      readonly status: typeof SUPERVISOR_STATUS.OK
      readonly stdout: string
      readonly stderr: string
    }
  | {
      readonly status:
        | typeof SUPERVISOR_STATUS.TIMEOUT
        | typeof SUPERVISOR_STATUS.ABORT
        | typeof SUPERVISOR_STATUS.EXIT
        | typeof SUPERVISOR_STATUS.ERROR
      readonly message: string
    }

function delayMs(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

export function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function killProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal)
  } catch {
    // Process group already exited.
  }
}

async function waitForGroupExit(pgid: number, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs
  while (isProcessGroupAlive(pgid) && Date.now() < deadline) {
    await delayMs(REAP_POLL_MS)
  }
  return !isProcessGroupAlive(pgid)
}

export async function reapProcessGroupAsync(
  pgid: number,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
): Promise<void> {
  if (!isProcessGroupAlive(pgid)) return
  killProcessGroup(pgid, "SIGTERM")
  const exitedGracefully = await waitForGroupExit(pgid, killGraceMs)
  if (exitedGracefully) return
  killProcessGroup(pgid, "SIGKILL")
  await waitForGroupExit(pgid, SIGKILL_WAIT_CAP_MS)
}

function buildCloseError(
  reason: TerminationReason | undefined,
  code: number | null,
  executablePath: string,
  timeoutMs: number,
  stderr: string,
): Error | undefined {
  if (reason === TERMINATION_REASON.ABORT) {
    return new Error(`Command aborted: ${executablePath}`)
  }
  if (reason === TERMINATION_REASON.TIMEOUT) {
    return new Error(`Command timed out after ${timeoutMs}ms: ${executablePath}`)
  }
  if (code !== 0) {
    return new Error(`Command exited with status ${String(code)}: ${stderr}`)
  }
  return undefined
}

export async function runProcessGroupAsync(
  executablePath: string,
  args: readonly string[],
  options: ProcessGroupAsyncOptions = {},
): Promise<ProcessGroupResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
  if (options.signal?.aborted) {
    throw new Error(`Command aborted: ${executablePath}`)
  }

  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executablePath, args, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let terminationReason: TerminationReason | undefined
    let teardownPromise: Promise<void> | undefined
    let settled = false

    const terminate = (reason: TerminationReason): void => {
      if (terminationReason !== undefined) return
      terminationReason = reason
      clearTimeout(timer)
      if (child.pid !== undefined) {
        teardownPromise = reapProcessGroupAsync(child.pid, killGraceMs)
      }
    }

    const timer = setTimeout(() => terminate(TERMINATION_REASON.TIMEOUT), timeoutMs)
    const onAbort = (): void => terminate(TERMINATION_REASON.ABORT)
    options.signal?.addEventListener("abort", onAbort, { once: true })

    const clearWatchers = (): void => {
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
    }

    const settleWithTeardown = async (
      error: Error | undefined,
      result?: ProcessGroupResult,
    ): Promise<void> => {
      if (settled) return
      settled = true
      clearWatchers()
      if (teardownPromise) await teardownPromise
      if (error) {
        rejectPromise(error)
        return
      }
      resolvePromise(result!)
    }

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk))
    child.on("error", (error) => {
      void settleWithTeardown(error)
    })
    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8")
      const stderr = Buffer.concat(stderrChunks).toString("utf8")
      const closeError = buildCloseError(terminationReason, code, executablePath, timeoutMs, stderr)
      void settleWithTeardown(closeError, { stdout, stderr })
    })
  })
}

export function runProcessGroupSync(
  executablePath: string,
  args: readonly string[],
  options: ProcessGroupSyncOptions = {},
): ProcessGroupResult {
  if (options.signal?.aborted) {
    throw new Error(`Command aborted: ${executablePath}`)
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
  const payload: SupervisorPayload = {
    executablePath,
    args,
    timeoutMs,
    killGraceMs,
    cancelFile: options.cancelFile,
  }
  const result = spawnSync(process.execPath, [SUPERVISOR_SCRIPT, JSON.stringify(payload)], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  })
  if (result.error) throw result.error
  const raw = (result.stdout ?? "").trim()
  if (raw.length === 0) {
    throw new Error(
      `Process supervisor failed (status ${String(result.status)}): ${result.stderr ?? ""}`,
    )
  }
  const parsed = JSON.parse(raw) as SupervisorOutput
  if (parsed.status === SUPERVISOR_STATUS.OK) {
    return { stdout: parsed.stdout, stderr: parsed.stderr }
  }
  throw new Error(parsed.message)
}
