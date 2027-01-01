import type { Runtime } from "@waffle-os/runtime"
import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectExecution,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY, type CanonicalFamily } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

/** What a recording can't hold: a terminal, a pager, threads, and messages with a number that is another one on Linux. */

const FOLDER = "/tmp/xan-guest"
const XAN = "/usr/bin/xan"
const PAGER = "/usr/bin/less"
const ENVIRONMENT = { PATH: "/usr/bin:/bin", HOME: FOLDER, TERM: "xterm" } as const
const ESCAPE = "\u001b"
const COLOR = /^\[[0-9;]*m/
const ROWS = 20_000
const GROUPS = 7
const decoder = new TextDecoder()

const run = (session: FamilyAcceptanceSession, args: readonly string[]) =>
  session.exec(commandRequest(["xan"].concat(args), FOLDER, ENVIRONMENT))

async function answer(session: FamilyAcceptanceSession, args: readonly string[]) {
  const { exit, stdout, stderr } = await run(session, args)
  assert(
    exit.kind === "exited" && exit.code === 0,
    `xan ${args.join(" ")}: ${JSON.stringify(exit)} ${decoder.decode(stderr)}`,
  )
  return decoder.decode(stdout)
}

/** Each check starts in an empty folder. */
function guestCase(
  name: string,
  check: (session: FamilyAcceptanceSession) => Promise<void>,
  needs?: readonly CanonicalFamily[],
): FamilyAcceptanceCase {
  return {
    name,
    family: FAMILY.XAN,
    needs,
    run: async (session) => {
      await session.filesystem.remove(FOLDER)
      await session.filesystem.mkdirp(FOLDER)
      try {
        await check(session)
      } finally {
        await session.filesystem.remove(FOLDER)
      }
    },
  }
}

async function onTerminal(runtime: Runtime, cols: number, args: readonly string[]) {
  const terminal = runtime.openTerminal({ cols, rows: 24 })
  const output = new Response(terminal.output).text()
  try {
    const command = runtime.spawn(XAN, args, { cwd: FOLDER, env: ENVIRONMENT, terminal })
    const { exit } = await command.result
    assert(exit?.kind === "exited" && exit.code === 0, `xan ended with ${JSON.stringify(exit)}`)
    // The terminal can still hold the last output, which `close` alone discards.
    await terminal.closeAndDrain()
  } finally {
    terminal.close()
  }
  return (await output).replaceAll("\r\n", "\n")
}

async function terminalWidth({ runtime, filesystem }: FamilyAcceptanceSession) {
  const cells = Array.from("wxyz", (letter) => letter.repeat(60)).join(",")
  await filesystem.writeFile(`${FOLDER}/wide.csv`, `a,b,c,d\n${cells}\n`)
  for (const [cols, expected] of Object.entries(WIDEST_LINE)) {
    const shown = await onTerminal(runtime, Number(cols), ["view", "wide.csv"])
    const lines = withoutColors(shown).split("\n")
    const widest = Math.max(...lines.map((line) => line.length))
    assert(shown.includes(ESCAPE), "A terminal gets colors")
    assert(widest === expected, `${cols} columns: the widest line has ${widest}, not ${expected}`)
  }
}

/** What xan prints on a Linux terminal with so many columns. */
const WIDEST_LINE = { 40: 43, 80: 72, 160: 160 } as const

/** xan forks, and the process that started becomes the pager: it has to get every line and keep its exit status. */
export async function checkPager({ runtime, filesystem }: FamilyAcceptanceSession) {
  await filesystem.writeFile(`${FOLDER}/table.csv`, table())
  const args = ["view", "-p", "-l", "300", "table.csv"]
  const shown = await onTerminal(runtime, 80, args)
  const rows = withoutColors(shown).match(/text \d+/g) ?? []
  assert(rows.length === 300, `The pager got ${rows.length} of 300 rows`)
  assert(shown.includes(PAGER_MARK), "The pager did not run")
}

/** Written by the pager of this test, in place of `less`. */
export const PAGER_MARK = "<end of the pager>"

async function shellPager(session: FamilyAcceptanceSession) {
  const { filesystem } = session
  const script = `#!/bin/sh\n[ "$*" = -SR ] || exit 2\nwhile IFS= read -r line; do printf '%s\\n' "$line"; done\necho '${PAGER_MARK}'\n`
  await filesystem.writeFile(PAGER, script)
  await filesystem.chmod(PAGER, 0o755)
  try {
    await checkPager(session)
  } finally {
    await filesystem.remove(PAGER)
  }
}

/** The multiplier shares no factor with the row count, so every key occurs once and out of order. */
function table() {
  const rows = Array.from({ length: ROWS }, (_, row) => {
    const key = (row * 7919) % ROWS
    return `${key},group${key % GROUPS},text ${key},${key % 1000}`
  })
  return `key,group,text,value\n${rows.join("\n")}\n`
}

const withoutColors = (text: string) =>
  text
    .split(ESCAPE)
    .map((part) => part.replace(COLOR, ""))
    .join("")

const sortedLines = (text: string) => text.split("\n").toSorted().join("\n")

/** Each command says the same with threads. The order of rows and groups may change, as on Linux. */
async function threads(session: FamilyAcceptanceSession) {
  await session.filesystem.writeFile(`${FOLDER}/table.csv`, table())
  await session.filesystem.writeFile(`${FOLDER}/small.csv`, "key\n1\n2\n")
  const commands: readonly (readonly [command: string, ...args: string[]])[] = [
    ["count"],
    ["groupby", "group", "sum(value), count()"],
    ["frequency", "-s", "group"],
    ["agg", "sum(value), max(key)"],
    ["search", "-s", "text", "77"],
    ["map", "value * 2 as double"],
  ]
  for (const [name, ...rest] of commands) {
    const alone = await answer(session, [name].concat(rest, "table.csv"))
    assert(alone.length > 1, `${name} has no answer`)
    for (const option of ["-t4", "-p"]) {
      const together = await answer(session, [name, option].concat(rest, "table.csv"))
      assert(sortedLines(alone) === sortedLines(together), `${name} differs with ${option}`)
    }
  }
  const sorted = await answer(session, ["sort", "-N", "-s", "key", "table.csv"])
  assert(sorted === (await answer(session, ["sort", "-p", "-N", "-s", "key", "table.csv"])), "sort")
  const counted = await answer(session, [
    "parallel",
    "count",
    "-S",
    "file",
    "-t",
    "2",
    "table.csv",
    "small.csv",
  ])
  assert(
    sortedLines(counted) === sortedLines(`file,count\ntable.csv,${ROWS}\nsmall.csv,2\n`),
    `parallel count: ${counted}`,
  )
}

/** With a single file, `parallel` says whether it found only one processor. */
async function processors(session: FamilyAcceptanceSession) {
  await session.filesystem.writeFile(`${FOLDER}/table.csv`, table())
  const { exit, stdout, stderr } = await run(session, ["parallel", "count", "table.csv"])
  const said = decoder.decode(stderr)
  assert(
    exit.kind === "exited" && exit.code === 0 && decoder.decode(stdout) === `${ROWS}\n`,
    `parallel count: ${JSON.stringify(exit)} ${said}`,
  )
  const expected = navigator.hardwareConcurrency > 1 ? "" : "nothing is actually parallelized!\n"
  assert(said === expected, `${navigator.hardwareConcurrency} processors, xan said: ${said}`)
}

/** The words are Linux's. The numbers are the C library's: 2, 13 and 21 on Linux. */
async function errorNumbers(session: FamilyAcceptanceSession) {
  const { filesystem } = session
  await filesystem.mkdirp(`${FOLDER}/folder`)
  for (const [name, mode] of Object.entries({
    "a.csv": 0o644,
    "locked.csv": 0o444,
    "secret.csv": 0,
  })) {
    await filesystem.writeFile(`${FOLDER}/${name}`, "a\n1\n")
    await filesystem.chmod(`${FOLDER}/${name}`, mode)
  }
  const missing = "No such file or directory (os error 44)"
  const denied = "Permission denied (os error 2)"
  const directory = "Is a directory (os error 31)"
  const failures = [
    [["count", "missing.csv"], `failed to open missing.csv: ${missing}`],
    [["join", "a", "a.csv", "a", "missing.csv"], `failed to open missing.csv: ${missing}`],
    [["fmt", "-o", "none/out.csv", "a.csv"], missing],
    [["count", "secret.csv"], `failed to open secret.csv: ${denied}`],
    [["sort", "-o", "locked.csv", "a.csv"], denied],
    [["count", "folder"], directory],
    [["sort", "-o", "folder", "a.csv"], directory],
  ] as const
  for (const [args, message] of failures)
    expectExecution(await run(session, args), 1, "", `xan ${args[0]}: ${message}\n`)
}

/** A limit that the README names: the index of `dedup -e` is a mapped file that several processes could write to. */
async function externalDedup(session: FamilyAcceptanceSession) {
  await session.filesystem.writeFile(`${FOLDER}/a.csv`, "a\n1\n1\n")
  const message = "xan dedup: Function not implemented (os error 52)\n"
  expectExecution(await run(session, ["dedup", "-e", "-s", "a", "a.csv"]), 1, "a\n", message)
}

export const xanAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(FAMILY.XAN, cases, recording, lock.upstream.archive.sha256),
  guestCase("xan fits a table into the terminal", terminalWidth),
  guestCase("xan hands a table to the pager", shellPager, [FAMILY.DASH]),
  guestCase("xan answers the same with threads", threads),
  guestCase("xan uses the computer's processors", processors),
  guestCase("xan reports files it can't use", errorNumbers),
  guestCase("xan refuses dedup on disk", externalDedup),
]
