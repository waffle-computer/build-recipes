/**
 * Records what sdiff does in a terminal on Linux. Usage: bun record-sdiff-sessions.ts SDIFF.
 * sdiff finds `diff` in /usr/bin, so the one of the same build has to be there.
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { constants, tmpdir } from "node:os"
import { join } from "node:path"
import {
  follow,
  SESSION_ARGS,
  SESSION_ENVIRONMENT,
  sessions,
  sessionText,
  TERMINAL_SIZE,
  type RecordedSession,
  type SdiffSession,
} from "./sdiff-sessions.ts"

const TIMEOUT_MS = 20_000
const sdiff = process.argv[2]
assert.ok(sdiff, "Name the native sdiff")

async function record(item: SdiffSession): Promise<RecordedSession> {
  const folder = mkdtempSync(join(tmpdir(), "sdiff-session-"))
  try {
    writeFileSync(join(folder, "a"), item.a)
    writeFileSync(join(folder, "b"), item.b)
    writeFileSync(join(folder, "editor"), item.editor, { mode: 0o755 })
    const reader = follow(item, (text) => terminal.write(text))
    const terminal = new Bun.Terminal({ ...TERMINAL_SIZE, data: (_, bytes) => reader.read(bytes) })
    // Keys send signals only in the controlling terminal, which Bun doesn't make it.
    const child = Bun.spawn(["setsid", "--ctty", sdiff!, ...SESSION_ARGS], {
      cwd: folder,
      env: SESSION_ENVIRONMENT,
      terminal,
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
    })
    await child.exited
    terminal.close()
    const signal = child.signalCode && constants.signals[child.signalCode as NodeJS.Signals]
    assert.notEqual(signal, constants.signals.SIGKILL, `${item.name} hangs`)
    return {
      name: item.name,
      exit: signal ? { signal } : { status: child.exitCode! },
      screen: await sessionText(reader.shown),
      out: await sessionText([readFileSync(join(folder, "out"))]),
    }
  } finally {
    rmSync(folder, { recursive: true })
  }
}

const recorded: RecordedSession[] = []
for (const item of sessions) recorded.push(await record(item))
const file = join(import.meta.dirname, "sdiff-recording.json")
writeFileSync(file, `${JSON.stringify(recorded, null, 2)}\n`)
console.log(`${recorded.length} sessions recorded`)
