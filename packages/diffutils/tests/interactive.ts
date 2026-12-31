import type { Runtime } from "@waffle-os/runtime"
import { Signal } from "../../../tools/acceptance/launch.ts"
import {
  assert,
  commandRequest,
  expectExit,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"

const FOLDER = "/tmp/sdiff"
const EDITOR = "./editor"
const OUTPUT = `${FOLDER}/out`
const DEADLINE_MS = 60_000
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const options = {
  cwd: FOLDER,
  env: { LC_ALL: "C", PATH: "/usr/bin:/bin", TERM: "xterm", EDITOR, TMPDIR: FOLDER },
  deadlineMs: DEADLINE_MS,
}

// Each editor command starts with different text. The editor appends one line.
const commands: readonly [string, string][] = [
  ["l", "left"],
  ["1", "left"],
  ["r", "right"],
  ["2", "right"],
  ["s\nl", "left"],
  ["v\nr", "right"],
  ["e", "edited"],
  ["el", "left\nedited"],
  ["e1", "left\nedited"],
  ["er", "right\nedited"],
  ["e2", "right\nedited"],
  ["eb", "left\nright\nedited"],
  ["ed", "--- a 2\nleft\n+++ b 2\nright\nedited"],
]

async function atPrompt(runtime: Runtime, answer?: string) {
  const terminal = runtime.openTerminal({ cols: 80, rows: 24 })
  const proc = runtime.spawn("/usr/bin/sdiff", ["-w", "36", "-o", "out", "a", "b"], {
    ...options,
    terminal,
  })
  let output = ""
  let answered = false
  const sink = new WritableStream<Uint8Array>({
    async write(bytes) {
      output += decoder.decode(bytes)
      if (answered || !output.includes("%")) return
      answered = true
      // GNU sdiff uses SA_RESTART. Leading whitespace makes it check pending signals after getchar.
      if (answer === undefined) await proc.signal(Signal.SIGINT)
      const input = encoder.encode((answer ?? " ") + "\n")
      assert(terminal.write(input) === input.length, "Incomplete sdiff command")
    },
  })
  const drain = terminal.output.pipeTo(sink)
  const { exit } = await proc.result.finally(() => terminal.close())
  await drain
  assert(answered && exit, `No sdiff prompt or exit: ${output}`)
  if (answer === undefined) {
    assert(exit.kind === "signaled" && exit.code === Signal.SIGINT, JSON.stringify(exit))
    return
  }
  expectExit(exit, answer === "q" ? 2 : 1)
  const actual = decoder.decode(await runtime.filesystem.readFile(OUTPUT))
  if (answer.startsWith("s")) assert(!output.includes("three"), output)
  if (answer.startsWith("v")) assert(output.includes("three"), output)
  return actual
}

async function missingDiff(session: FamilyAcceptanceSession) {
  for (const argv of [
    ["diff3", "a", "a", "b"],
    ["sdiff", "-o", "out", "a", "b"],
  ]) {
    const result = await session.exec(commandRequest(argv, FOLDER, { PATH: ".", LC_ALL: "C" }))
    expectExit(result.exit, 2)
    const error = decoder.decode(result.stderr)
    assert(error.endsWith("subsidiary program 'diff' not found\n"), error)
  }
}

export async function interactiveMerge(session: FamilyAcceptanceSession) {
  const { runtime, filesystem } = session
  await filesystem.mkdirp(FOLDER)
  await filesystem.writeFile(`${FOLDER}/a`, "one\nleft\nthree\n")
  await filesystem.writeFile(`${FOLDER}/b`, "one\nright\nthree\n")
  await filesystem.writeFile(`${FOLDER}/editor`, '#!/bin/sh\nprintf "edited\\n" >> "$1"\n')
  const files = await filesystem.root("/")
  try {
    await files.chmod(`${FOLDER}/editor`, 0o755)
  } finally {
    await files.close()
  }
  await missingDiff(session)
  for (const [command, expected] of commands) {
    const merged = await atPrompt(runtime, command)
    assert(merged === `one\n${expected}\nthree\n`, `${command}: ${merged}`)
  }
  assert((await atPrompt(runtime, "q")) === "one\n", "sdiff failed to quit at the first change")
  await atPrompt(runtime)
}
