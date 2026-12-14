import { existsSync } from "node:fs"
import {
  SUPERVISOR_STATUS,
  runProcessGroupAsync,
  type SupervisorOutput,
  type SupervisorPayload,
} from "./process-group.ts"

const CANCEL_POLL_MS = 20

function classifySupervisorError(message: string): SupervisorOutput {
  if (message.startsWith("Command aborted:")) {
    return { status: SUPERVISOR_STATUS.ABORT, message }
  }
  if (message.startsWith("Command timed out")) {
    return { status: SUPERVISOR_STATUS.TIMEOUT, message }
  }
  if (message.startsWith("Command exited")) {
    return { status: SUPERVISOR_STATUS.EXIT, message }
  }
  return { status: SUPERVISOR_STATUS.ERROR, message }
}

async function main(): Promise<void> {
  const rawPayload = process.argv[2]
  if (!rawPayload) {
    process.stdout.write(
      `${JSON.stringify({ status: SUPERVISOR_STATUS.ERROR, message: "Missing supervisor payload" })}\n`,
    )
    return
  }
  const payload = JSON.parse(rawPayload) as SupervisorPayload
  const controller = new AbortController()
  let cancelTimer: ReturnType<typeof setInterval> | undefined

  if (payload.cancelFile) {
    const cancelPath = payload.cancelFile
    if (existsSync(cancelPath)) {
      controller.abort()
    } else {
      cancelTimer = setInterval(() => {
        if (existsSync(cancelPath)) controller.abort()
      }, CANCEL_POLL_MS)
    }
  }

  try {
    const result = await runProcessGroupAsync(payload.executablePath, payload.args, {
      timeoutMs: payload.timeoutMs,
      killGraceMs: payload.killGraceMs,
      signal: controller.signal,
    })
    const output: SupervisorOutput = {
      status: SUPERVISOR_STATUS.OK,
      stdout: result.stdout,
      stderr: result.stderr,
    }
    process.stdout.write(`${JSON.stringify(output)}\n`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stdout.write(`${JSON.stringify(classifySupervisorError(message))}\n`)
  } finally {
    if (cancelTimer) clearInterval(cancelTimer)
  }
}

await main()
