import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectExecution,
  type Execution,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

/**
 * What a recording can't hold: messages with a time or a random name, a folder's rights, a
 * terminal, and what Go's own library does differently for WASI.
 */

const FOLDER = "/tmp/yq-guest"
const READ_ONLY_FOLDER = 0o555
const FOLDER_RIGHTS = 0o755
/** So many need more than the 256 MiB of memory that a program gets otherwise. */
const ENTRIES = 40_000
const decoder = new TextDecoder()

type Check = (session: FamilyAcceptanceSession) => Promise<void>

const run = (
  session: FamilyAcceptanceSession,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
) => session.exec(commandRequest(["yq"].concat(args), FOLDER, env))

/** Each check starts in an empty folder. */
function guestCase(name: string, check: Check): FamilyAcceptanceCase {
  return {
    name,
    family: FAMILY.YQ,
    run: async (session) => {
      const { filesystem } = session
      await filesystem.remove(FOLDER)
      await filesystem.mkdirp(FOLDER)
      try {
        await check(session)
      } finally {
        await filesystem.remove(FOLDER)
      }
    },
  }
}

function expectFailure({ exit, stdout, stderr }: Execution, message: RegExp) {
  const text = decoder.decode(stderr)
  assert(
    exit.kind === "exited" && exit.code === 1,
    `yq ended with ${JSON.stringify(exit)}: ${text}`,
  )
  assert(stdout.length === 0, `yq printed ${decoder.decode(stdout)}`)
  assert(message.test(text), `yq wrote ${JSON.stringify(text)}`)
}

/** `-i` writes a new file next to the old one, so the folder's rights count and not only the file's. */
const readOnlyFolder: Check = async (session) => {
  const { filesystem } = session
  const folder = `${FOLDER}/locked`
  await filesystem.mkdirp(folder)
  await filesystem.writeFile(`${folder}/a.yaml`, "a: 1\n")
  await filesystem.chmod(folder, READ_ONLY_FOLDER)
  try {
    expectFailure(
      await run(session, ["-i", ".a = 2", "locked/a.yaml"]),
      /^Error: open locked\/\.yq-inplace-\d+: permission denied\n$/i,
    )
    expectFailure(
      await run(session, ["-n", "-s", '"locked/new"', "1"]),
      /^Error: openat locked\/\.yq-split-[0-9a-f]+: permission denied\n$/i,
    )
    expectExecution(await run(session, [".", "locked/a.yaml"]), 0, "a: 1\n")
    expectExecution(await run(session, ["-n", 'load("locked/a.yaml") | .a']), 0, "1\n")
  } finally {
    await filesystem.chmod(folder, FOLDER_RIGHTS)
  }
}

/** Go begins the kernel's messages with a capital letter in a program for WASI, and with a small one on Linux. */
const missingFiles: Check = async (session) => {
  const { filesystem } = session
  await filesystem.mkdirp(`${FOLDER}/folder`)
  await filesystem.writeFile(`${FOLDER}/secret.yaml`, "a: 1\n")
  await filesystem.chmod(`${FOLDER}/secret.yaml`, 0)
  const refusals = [
    ["missing.yaml", /^Error: open missing\.yaml: no such file or directory\n$/i],
    ["folder", /^Error: read folder: is a directory\n$/i],
    ["secret.yaml", /^Error: open secret\.yaml: permission denied\n$/i],
    ["secret.yaml/below", /^Error: open secret\.yaml\/below: not a directory\n$/i],
  ] as const
  for (const [file, message] of refusals) {
    expectFailure(await run(session, [".a", file]), message)
    expectFailure(await run(session, ["-i", ".a = 1", file]), /^Error: /)
  }
}

/** The warning starts with the time, so only its end can be compared. */
const splitStaysInside: Check = async (session) => {
  const outside = await run(session, ["-n", "-s", '"../outside"', "1"])
  expectFailure(
    outside,
    /\nError: split-exp output path "\.\.\/outside\.yml" was rejected: path must stay within the current directory; use --security-allow-write-any-path to override\n$/,
  )
  const { filesystem } = session
  expectExecution(
    await run(session, ["-n", "--security-allow-write-any-path", "-s", `"${FOLDER}/a/b"`, "1"]),
    0,
    "",
  )
  assert((await filesystem.readText(`${FOLDER}/a/b.yml`)) === "1\n", "yq wrote outside")
}

/** The module that looks for a terminal answers no in every WASI program, so colors need `-C`. */
const terminalStaysPlain: Check = async ({ runtime }) => {
  const terminal = runtime.openTerminal({ cols: 80, rows: 24 })
  const output = new Response(terminal.output).text()
  try {
    const args = ["-n", '{"a": 1}']
    const env = { TERM: "xterm-256color" }
    const { exit } = await runtime.spawn("/usr/bin/yq", args, { cwd: FOLDER, env, terminal }).result
    assert(exit?.kind === "exited" && exit.code === 0, `yq ended with ${JSON.stringify(exit)}`)
    await terminal.closeAndDrain()
  } finally {
    terminal.close()
  }
  const text = await output
  assert(text === "a: 1\r\n", `On a terminal: ${JSON.stringify(text)}`)
}

/** Go's library finds no time zones by itself in a program for WASI. `ZONEINFO` names the folder. */
const timeZones: Check = async (session) => {
  const args = ["-n", '"2026-01-02T03:04:05Z" | tz("Asia/Tokyo")']
  const zones = { ZONEINFO: "/usr/share/zoneinfo" }
  expectExecution(await run(session, args, zones), 0, "2026-01-02T12:04:05+09:00\n")
  expectFailure(await run(session, args), /^Error: could not load tz \[Asia\/Tokyo\]: /)
}

/** A file that yq reads and writes in many calls. */
const largeFile: Check = async (session) => {
  const { filesystem } = session
  const entry = (index: number, replicas: number) =>
    `- name: service-${index} # number ${index}\n  replicas: ${replicas}\n`
  const list = (replicas: number) =>
    Array.from({ length: ENTRIES }, (_, index) => entry(index, replicas)).join("")
  await filesystem.writeFile(`${FOLDER}/large.yaml`, list(1))
  expectExecution(await run(session, ["-i", ".[].replicas = 2", "large.yaml"]), 0, "")
  const written = await filesystem.readText(`${FOLDER}/large.yaml`)
  assert(written === list(2), `yq wrote ${written?.length} characters`)
}

export const yqAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(FAMILY.YQ, cases, recording, lock.upstream.archive.sha256),
  guestCase("yq leaves a folder alone that it may not write", readOnlyFolder),
  guestCase("yq reports files that it can't read", missingFiles),
  guestCase("yq -s stays in the current folder unless allowed", splitStaysInside),
  guestCase("yq prints without colors on a terminal", terminalStaysPlain),
  guestCase("yq converts to a time zone from ZONEINFO", timeZones),
  guestCase(`yq changes a file with ${ENTRIES} entries`, largeFile),
]
