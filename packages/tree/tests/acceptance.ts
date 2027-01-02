import type { Runtime } from "@waffle-os/runtime"
import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectExecution,
  expectExit,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

/**
 * What a recording can't hold: a terminal, a folder's own size and rights, owners, inode numbers, names that aren't
 * UTF-8, and trees too large for a file in the repository. The texts are Linux's.
 */

const FOLDER = "/tmp/tree-guest"
/** Every program runs as this user, whose group has the same name and number. */
const USER = { id: 1000, name: "user" } as const
const NANOSECONDS = 1_000_000_000n
const UTF8 = { LC_ALL: "C.UTF-8" } as const
const decoder = new TextDecoder()
const MANY = 3000
/** The path stays below the 4096 bytes that Linux and tree allow. */
const DEPTH = 1500

type Root = Awaited<ReturnType<Runtime["filesystem"]["root"]>>
type Check = (session: FamilyAcceptanceSession, files: Root) => Promise<void>

const run = (
  session: FamilyAcceptanceSession,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
) => session.exec(commandRequest(["tree"].concat(args), FOLDER, { LC_ALL: "C", TZ: "UTC", ...env }))

/** Each check starts in an empty folder. */
function guestCase(name: string, check: Check): FamilyAcceptanceCase {
  return {
    name,
    family: FAMILY.TREE,
    run: async (session) => {
      const { filesystem } = session
      await filesystem.remove(FOLDER)
      await filesystem.mkdirp(FOLDER)
      const files = await filesystem.root("/")
      try {
        await check(session, files)
      } finally {
        await files.close()
        await filesystem.remove(FOLDER)
      }
    },
  }
}

async function onTerminal(runtime: Runtime, env: Readonly<Record<string, string>>) {
  const terminal = runtime.openTerminal({ cols: 80, rows: 24 })
  const output = new Response(terminal.output).text()
  try {
    const command = runtime.spawn("/usr/bin/tree", ["colors"], { cwd: FOLDER, env, terminal })
    const { exit } = await command.result
    assert(exit?.kind === "exited" && exit.code === 0, `tree ended with ${JSON.stringify(exit)}`)
    // The terminal can still hold the last output, which `close` alone discards.
    await terminal.closeAndDrain()
  } finally {
    terminal.close()
  }
  return (await output).replaceAll("\r\n", "\n")
}

const drawn = (folder: string, program: string) =>
  `${folder}\n├── plain\n└── ${program}\n\n1 directory, 2 files\n`

/** A terminal gets colors when LS_COLORS and TERM are set, a pipe gets none. */
const terminalColors: Check = async (session) => {
  const { filesystem, runtime } = session
  await filesystem.mkdirp(`${FOLDER}/colors`)
  await filesystem.writeFile(`${FOLDER}/colors/plain`, "")
  await filesystem.writeFile(`${FOLDER}/colors/run`, "")
  await filesystem.chmod(`${FOLDER}/colors/run`, 0o755)
  const env = { ...UTF8, TERM: "xterm-256color", LS_COLORS: "di=01;34:ex=01;32" }
  const colored = drawn("\u001b[01;34mcolors\u001b[0m", "\u001b[01;32mrun\u001b[0m")
  const plain = drawn("colors", "run")
  const terminalCases = [
    [env, colored],
    [{ ...env, NO_COLOR: "1" }, plain],
    [{ ...UTF8, LS_COLORS: env.LS_COLORS }, plain],
    [{ ...UTF8, TERM: env.TERM }, plain],
  ] as const
  for (const [variables, expected] of terminalCases) {
    const actual = await onTerminal(runtime, variables)
    assert(actual === expected, `On a terminal: ${JSON.stringify(actual)}`)
  }
  expectExecution(await run(session, ["colors"], env), 0, plain)
}

const lockedFolder: Check = async (session) => {
  const { filesystem } = session
  await filesystem.mkdirp(`${FOLDER}/real/locked`)
  await filesystem.writeFile(`${FOLDER}/real/f`, "x\n")
  await filesystem.chmod(`${FOLDER}/real/locked`, 0)
  try {
    expectExecution(
      await run(session, ["real"]),
      2,
      "real\n|-- f\n`-- locked  [error opening dir]\n\n2 directories, 1 file\n",
    )
    expectExecution(
      await run(session, ["real/locked"]),
      0,
      "real/locked  [error opening dir]\n\n0 directories, 1 file\n",
    )
  } finally {
    await filesystem.chmod(`${FOLDER}/real/locked`, 0o755)
  }
}

const bytesOf = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0))

const namesNotUtf8: Check = async (session, files) => {
  await session.filesystem.mkdirp(`${FOLDER}/bytes`)
  await files.symlink(bytesOf("t\xff"), bytesOf(`${FOLDER}/bytes/n\xfe\xc3(`))
  const report = "\n1 directory, 1 file\n"
  expectExecution(
    await run(session, ["bytes"], UTF8),
    0,
    `bytes\n└── n\\376\\303( -> t\\377\n${report}`,
  )
  expectExecution(
    await run(session, ["-N", "bytes"]),
    0,
    bytesOf(`bytes\n\`-- n\xfe\xc3( -> t\xff\n${report}`),
  )
}

/** Owner, group, inode and device numbers, the size and the times are the ones the runtime reports. */
const guestFacts: Check = async (session, files) => {
  const file = `${FOLDER}/facts/file`
  await session.filesystem.mkdirp(`${FOLDER}/facts`)
  await session.filesystem.writeFile(file, "12345")
  await files.setTimes(file, { mtimeNs: 981_173_106n * NANOSECONDS })
  await files.setTimes(`${FOLDER}/facts`, { mtimeNs: 1_015_218_367n * NANOSECONDS })
  const folder = await files.stat(`${FOLDER}/facts`)
  const { uid, gid, ino } = await files.stat(file)
  assert(uid === USER.id && gid === USER.id, `The file belongs to ${uid}:${gid}`)
  const owner = USER.name.padEnd(8)
  const inode = (value: bigint) => value.toString().padStart(7)
  const size = (value: bigint) => value.toString().padStart(11)
  expectExecution(
    await run(session, ["--inodes", "--noreport", "facts"]),
    0,
    `[${inode(folder.ino)}]  facts\n\`-- [${inode(ino)}]  file\n`,
  )
  expectExecution(
    await run(session, ["-pugsD", "--noreport", "facts"]),
    0,
    `[drwxr-xr-x ${owner} ${owner} ${size(folder.size)} Mar  4  2002]  facts\n` +
      `\`-- [-rw-r--r-- ${owner} ${owner} ${size(5n)} Feb  3  2001]  file\n`,
  )
  expectExecution(
    await run(session, ["--du", "facts"]),
    0,
    `[${size(folder.size + 5n)}]  facts\n\`-- [${size(5n)}]  file\n\n` +
      ` ${size(folder.size + 5n)} bytes used in 1 directory, 1 file\n`,
  )
}

const timeOrder: Check = async (session, files) => {
  const times = { old: 1n, newest: 3n, middle: 2n }
  for (const [name, seconds] of Object.entries(times)) {
    await session.filesystem.writeFile(`${FOLDER}/${name}`, "")
    await files.setTimes(`${FOLDER}/${name}`, { mtimeNs: seconds * NANOSECONDS })
  }
  const args = ["-t", "-i", "--noreport"]
  expectExecution(await run(session, args), 0, ".\nold\nmiddle\nnewest\n")
  expectExecution(await run(session, args.concat("-r")), 0, ".\nnewest\nmiddle\nold\n")
}

const manyFiles: Check = async (session) => {
  await session.filesystem.mkdirp(`${FOLDER}/many`)
  const names = Array.from({ length: MANY }, (_, index) => `f${String(index).padStart(5, "0")}`)
  await Promise.all(names.map((name) => session.filesystem.writeFile(`${FOLDER}/many/${name}`, "")))
  expectExecution(
    await run(session, ["-i", "many"]),
    0,
    `many\n${names.join("\n")}\n\n1 directory, ${MANY} files\n`,
  )
}

/** Every folder of a path is one level of recursion in tree. */
const deepFolders: Check = async (session) => {
  await session.filesystem.mkdirp(`${FOLDER}/deep${"/d".repeat(DEPTH)}`)
  const lines = Array.from({ length: DEPTH }, (_, level) => `${"    ".repeat(level)}\`-- d\n`)
  const expected = `deep\n${lines.join("")}\n${DEPTH + 1} directories, 0 files\n`
  expectExecution(await run(session, ["deep"]), 0, expected)
  const { exit, stdout } = await run(session, ["--du", "-J", "deep"])
  expectExit(exit, 0)
  const [, report] = JSON.parse(decoder.decode(stdout))
  assert(
    report?.type === "report" && report.directories === DEPTH + 1 && report.files === 0,
    "The whole tree is read before it is printed",
  )
}

export const treeAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(FAMILY.TREE, cases, recording, lock.upstream.archive.sha256),
  guestCase("tree colors a terminal by LS_COLORS and leaves a pipe plain", terminalColors),
  guestCase("tree reports a folder without rights", lockedFolder),
  guestCase("tree prints names that are not UTF-8", namesNotUtf8),
  guestCase("tree prints owners, inodes, sizes and times", guestFacts),
  guestCase("tree sorts by time", timeOrder),
  guestCase(`tree lists ${MANY} files`, manyFiles),
  guestCase(`tree descends ${DEPTH} folders`, deepFolders),
]
