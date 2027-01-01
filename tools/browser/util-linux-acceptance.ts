import type { Runtime } from "@waffle-os/runtime"
import sources from "../../packages/util-linux/sources.lock.json" with { type: "json" }
import { cases } from "../../packages/util-linux/tests/linux-cases.ts"
import recording from "../../packages/util-linux/tests/linux-recording.json" with { type: "json" }
import { linuxAcceptance } from "../acceptance/linux-cases.ts"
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

const bytes = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0))
const BYTES = { LC_ALL: "C" }
const UTF8 = { LC_ALL: "C.UTF-8" }

/**
 * `rev` 2.42.4 joins a line that fills its buffer, newline included, with the next one. The buffer
 * starts at `BUFSIZ`, 1024 in musl and 8192 in glibc, and doubles. Linux answers these lengths
 * right. A release with upstream's commit 580ded70dd40 does too: record them as Linux cases then.
 */
const BUFFER_LENGTHS = [1024, 2048, 4096] as const

function joinedLines(length: number): LibraryDifference {
  const padding = "a".repeat(length - 2)
  return {
    argv: ["rev"],
    stdin: `${padding}b\nsecond line\nthird\n`,
    status: 0,
    stdout: `enil dnoces\nb${padding}\ndriht\n`,
  }
}

interface LibraryDifference {
  readonly argv: readonly [string, ...string[]]
  readonly stdin?: string | Uint8Array
  readonly env?: Readonly<Record<string, string>>
  readonly status: number
  readonly stdout?: string | Uint8Array
  readonly stderr?: string
}

/**
 * Answers that differ on Linux because glibc isn't musl. glibc says `unrecognized option '--nope'`,
 * `Numerical result out of range` and `Invalid or incomplete multibyte or wide character`. With
 * `LC_ALL=C`, musl reads every byte as one printable character, while glibc's `rev` refuses bytes
 * above 127 and its `column` writes them as `\xff`. Without a locale musl takes UTF-8, glibc takes C.
 * glibc drops a character that the end of the input cuts off.
 */
const LIBRARY_DIFFERENCES: readonly LibraryDifference[] = [
  {
    argv: ["column", "--nope"],
    status: 1,
    stderr: `/usr/bin/column: unrecognized option: nope\nTry 'column --help' for more information.\n`,
  },
  {
    argv: ["rev", "--nope"],
    status: 1,
    stderr: `/usr/bin/rev: unrecognized option: nope\nTry 'rev --help' for more information.\n`,
  },
  {
    argv: ["column", "-c", "-4"],
    status: 1,
    stderr: "column: invalid columns argument: '-4': Result not representable\n",
  },
  {
    argv: ["rev"],
    stdin: bytes("ab\nx\xffy\n"),
    env: UTF8,
    status: 1,
    stdout: "ba\n",
    stderr: "rev: fgetwc() failed: Illegal byte sequence\n",
  },
  {
    argv: ["rev"],
    stdin: bytes("ab\nx\xffy\n"),
    env: BYTES,
    status: 0,
    stdout: bytes("ba\ny\xffx\n"),
  },
  {
    argv: ["column", "-t"],
    stdin: bytes("a\xff b\nok c\n"),
    env: BYTES,
    status: 0,
    stdout: bytes("a\xff   b\nok  c\n"),
  },
  { argv: ["column", "-t"], stdin: "日本 a\nb c\n", status: 0, stdout: "日本  a\nb     c\n" },
  {
    argv: ["rev"],
    stdin: bytes("ab\nc\xe2\x82"),
    env: UTF8,
    status: 1,
    stdout: "ba\n",
    stderr: "rev: fgetwc() failed: Illegal byte sequence\n",
  },
]

async function runLibraryDifferences(session: FamilyAcceptanceSession): Promise<void> {
  const differences = LIBRARY_DIFFERENCES.concat(BUFFER_LENGTHS.map(joinedLines))
  for (const { argv, stdin = "", env, status, stdout = "", stderr } of differences) {
    try {
      const request = stdinCommandRequest(argv, stdin, "/", env)
      // With and without a launcher the program then gets its path as `argv[0]`.
      const [name, ...args] = argv
      const result = await session.exec({ ...request, argv: [`/usr/bin/${name}`, ...args] })
      expectExecution(result, status, stdout, stderr)
    } catch (cause) {
      throw new Error(argv.join(" "), { cause })
    }
  }
}

/** Scripts with what bash prints for them on Linux. */
const PIPE_SCRIPTS: readonly (readonly [script: string, stdout: string])[] = [
  ["seq 200000 | rev | head -n 1; echo ${PIPESTATUS[*]}", "1\n141 141 0\n"],
  ["seq 200000 | column -t | head -n 1; echo ${PIPESTATUS[*]}", "1\n0 141 0\n"],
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
  linuxAcceptance(FAMILY.UTIL_LINUX, cases, recording, sources.upstream.archive.sha256),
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
