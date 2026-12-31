import type { Runtime } from "@waffle-os/runtime"
import { Signal } from "../../../tools/acceptance/launch.ts"
import {
  assert,
  commandRequest,
  expectExit,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"

const FOLDER = "/tmp/diff-tty"
const PAGER_FOLDER = "/tmp/diff-pager"
const RESET = "\x1b[0m"
const REMOVED = "\x1b[31m< a"
const ADDED = "\x1b[32m> b"
const DEADLINE_MS = 60_000
// A single colored line larger than the terminal and pipe buffers.
const longLine = () => "a".repeat(1024 * 1024) + "\n"

async function coloredDiff(runtime: Runtime, signal?: number) {
  const terminal = runtime.openTerminal({ cols: 80, rows: 24 })
  const command = runtime.spawn("/usr/bin/diff", ["--color=auto", "a", "b"], {
    cwd: FOLDER,
    env: { LC_ALL: "C", TERM: "xterm" },
    terminal,
    deadlineMs: DEADLINE_MS,
  })
  const decoder = new TextDecoder()
  let output = ""
  let sent = false
  const sink = new WritableStream<Uint8Array>({
    async write(bytes) {
      output += decoder.decode(bytes)
      if (!signal || sent || !output.includes(REMOVED)) return
      sent = true
      await command.signal(signal)
    },
  })
  const drained = terminal.output.pipeTo(sink)
  const { exit } = await command.result.finally(() => terminal.close())
  await drained
  assert(exit, "diff did not exit")
  assert(output.includes(REMOVED), "diff did not color the deletion")
  if (!signal) {
    expectExit(exit, 1)
    assert(output.includes(ADDED + RESET), "diff did not reset the insertion color")
    return
  }
  assert(exit.kind === "signaled" && exit.code === signal, JSON.stringify(exit))
  assert(output.endsWith(RESET), "diff left the terminal in color")
}

export async function terminalColors({ runtime, filesystem }: FamilyAcceptanceSession) {
  await filesystem.mkdirp(FOLDER)
  await filesystem.writeFile(`${FOLDER}/a`, "a\n")
  await filesystem.writeFile(`${FOLDER}/b`, "b\n")
  await coloredDiff(runtime)
  await filesystem.writeFile(`${FOLDER}/a`, longLine())
  await coloredDiff(runtime, Signal.SIGINT)
  await coloredDiff(runtime, Signal.SIGPIPE)
}

export async function pagerErrors(session: FamilyAcceptanceSession) {
  const { filesystem } = session
  await filesystem.mkdirp(PAGER_FOLDER)
  await filesystem.writeFile(`${PAGER_FOLDER}/a`, "a\n")
  await filesystem.writeFile(`${PAGER_FOLDER}/b`, "b\n")
  const request = commandRequest(["diff", "-l", "a", "b"], PAGER_FOLDER, { PATH: ".", LC_ALL: "C" })
  // A missing pager may close the pipe before diff flushes. Ignore SIGPIPE
  // for the status check, then force a broken pipe with a long line below.
  const missing = await session.exec(
    commandRequest(
      ["dash", "-c", "trap '' PIPE; exec /usr/bin/diff -l a b"],
      PAGER_FOLDER,
      request.env,
    ),
  )
  expectExit(missing.exit, 2)
  // The shell adds its own diagnostic before GNU diff reports exit 127.
  const error = new TextDecoder().decode(missing.stderr)
  assert(error.endsWith("diff: subsidiary program 'pr' not found\n"), error)
  await filesystem.writeFile(`${PAGER_FOLDER}/a`, longLine())
  const absent = await session.exec(request)
  assert(
    absent.exit.kind === "signaled" && absent.exit.code === Signal.SIGPIPE,
    JSON.stringify(absent.exit),
  )
  const path = `${PAGER_FOLDER}/pr`
  await filesystem.writeFile(path, "#!/bin/sh\nexit 0\n")
  const root = await filesystem.root("/")
  try {
    await root.chmod(path, 0o755)
    const { exit } = await session.exec(request)
    assert(exit.kind === "signaled" && exit.code === Signal.SIGPIPE, JSON.stringify(exit))
  } finally {
    await root.close()
    await filesystem.remove(path)
  }
}
