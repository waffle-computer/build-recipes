import type { Runtime } from "@waffle-os/runtime"
import sources from "../../packages/util-linux/sources.lock.json" with { type: "json" }
import { cases } from "../../packages/util-linux/tests/linux-cases.ts"
import recording from "../../packages/util-linux/tests/linux-recording.json" with { type: "json" }
import { linuxAcceptance, type LinuxRecording } from "../acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectExecution,
  expectExit,
  stdinCommandRequest,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../acceptance/session.ts"
import { FAMILY } from "../release-schema.ts"

const FOLDER = "/accept-util-linux"
const COLUMN = "/usr/bin/column"
const NUMBERS = Array.from({ length: 12 }, (_, index) => `${1000 + index}\n`).join("")
/** What the same programs print on terminals of these widths on Linux. */
const TERMINAL_LAYOUTS = [
  {
    cols: 20,
    rows: ["1000\t1006", "1001\t1007", "1002\t1008", "1003\t1009", "1004\t1010", "1005\t1011"],
  },
  {
    cols: 50,
    rows: ["1000\t1002\t1004\t1006\t1008\t1010", "1001\t1003\t1005\t1007\t1009\t1011"],
  },
] as const

async function printedOnTerminal(runtime: Runtime, cols: number): Promise<string> {
  const terminal = runtime.openTerminal({ cols, rows: 24 })
  const output = new Response(terminal.output).text()
  try {
    const { exit } = await runtime.spawn(COLUMN, ["numbers"], { cwd: FOLDER, terminal }).result
    assert(exit, "column did not end")
    expectExit(exit, 0)
  } finally {
    terminal.close()
  }
  return output
}

async function runTerminalWidths({ runtime, filesystem }: FamilyAcceptanceSession) {
  await filesystem.mkdirp(FOLDER)
  await filesystem.writeFile(`${FOLDER}/numbers`, NUMBERS)
  for (const { cols, rows } of TERMINAL_LAYOUTS) {
    const printed = await printedOnTerminal(runtime, cols)
    const expected = rows.map((row) => `${row}\r\n`).join("")
    assert(printed === expected, `${cols} columns: ${JSON.stringify(printed)}`)
  }
}

/**
 * musl words these two messages and, as POSIX asks of the C locale, reads every byte as one
 * character. glibc says `unrecognized option '--nope'` and `Invalid or incomplete multibyte or wide
 * character`, and refuses the byte in both locales.
 */
async function runLibraryDifferences(session: FamilyAcceptanceSession): Promise<void> {
  for (const program of ["column", "rev"]) {
    const path = `/usr/bin/${program}`
    const request = { ...commandRequest([program]), argv: [path, "--nope"] }
    expectExecution(
      await session.exec(request),
      1,
      "",
      `${path}: unrecognized option: nope\nTry '${program} --help' for more information.\n`,
    )
  }
  const stdin = new Uint8Array([0x61, 0x62, 0x0a, 0x78, 0xff, 0x79, 0x0a])
  const text = stdinCommandRequest(["rev"], stdin, "/", { LC_ALL: "C.UTF-8" })
  const message = "rev: fgetwc() failed: Illegal byte sequence\n"
  expectExecution(await session.exec(text), 1, "ba\n", message)
  const bytes = stdinCommandRequest(["rev"], stdin, "/", { LC_ALL: "C" })
  const reversed = new Uint8Array([0x62, 0x61, 0x0a, 0x79, 0xff, 0x78, 0x0a])
  expectExecution(await session.exec(bytes), 0, reversed)
}

/** Scripts with what bash prints for them on Linux. */
const PIPE_SCRIPTS: readonly (readonly [script: string, stdout: string])[] = [
  ["seq 200000 | rev | head -n 1; echo ${PIPESTATUS[*]}", "1\n0 141 0\n"],
  ["seq 200000 | column -c 20 | head -n 1; echo ${PIPESTATUS[*]}", "1\t100001\n0 141 0\n"],
  ["echo abc | rev > /dev/full; echo $?", "1\n"],
  ["echo 'a b' | column -t > /dev/full; echo $?", "1\n"],
  ["seq 3 | rev | column | tr '\\t' ,", "1,2,3\n"],
]

async function runPipes(session: FamilyAcceptanceSession): Promise<void> {
  for (const [script, stdout] of PIPE_SCRIPTS) {
    const request = commandRequest(["bash", "-c", `{ ${script}; } 2>/dev/null`])
    try {
      expectExecution(await session.exec(request), 0, stdout)
    } catch (cause) {
      throw new Error(script, { cause })
    }
  }
}

export const utilLinuxAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(
    FAMILY.UTIL_LINUX,
    cases,
    recording as unknown as LinuxRecording,
    sources.upstream.archive.sha256,
  ),
  {
    name: "column fits the width of its terminal",
    family: FAMILY.UTIL_LINUX,
    run: runTerminalWidths,
  },
  {
    name: "column and rev where musl differs from glibc",
    family: FAMILY.UTIL_LINUX,
    run: runLibraryDifferences,
  },
  {
    name: "column and rev in pipes that close and on a full disk",
    family: FAMILY.UTIL_LINUX,
    needs: [FAMILY.BASH, FAMILY.COREUTILS],
    run: runPipes,
  },
]
