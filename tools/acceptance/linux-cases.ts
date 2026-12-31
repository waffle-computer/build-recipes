import type { Runtime } from "@waffle-os/runtime"
import type { CanonicalFamily } from "../release-schema.ts"
import {
  assert,
  type Execution,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "./session.ts"

/**
 * Commands of a family with what the same upstream version answered on Linux. `scripts/record-linux-cases.ts` records
 * them. The replay uses only the runtime's page API, so one recording serves the family's own test and every browser.
 */

/** Both sides run in this folder, so that a program may print it. */
export const CASE_FOLDER = "/tmp/linux-cases"
export const CASE_ENVIRONMENT = {
  PATH: "/usr/bin:/bin",
  HOME: CASE_FOLDER,
  LC_ALL: "C",
  TZ: "UTC",
} as const
/** The time of every file that a case starts with. A program that keeps a file's time shows it. */
export const FIXTURE_TIME_SECONDS = 1_767_323_045
/** A file changed later than this got the time of the run, which is not recorded. */
const RUN_TIME_SECONDS = 1_780_000_000
/** A longer text is recorded as its length and hash. */
const LONGEST_TEXT = 4000

export type Fixture =
  | string
  | Uint8Array
  | { readonly link: string }
  | { readonly text: string | Uint8Array; readonly mode: number }

export interface LinuxCommand {
  /** The first word is the name of a program in `/usr/bin`. */
  readonly argv: readonly [string, ...string[]]
  readonly stdin?: string | Uint8Array
  readonly env?: Readonly<Record<string, string>>
}

export interface LinuxCase {
  readonly name: string
  /** Paths below the case's folder. A folder comes with its first file. */
  readonly files?: Readonly<Record<string, Fixture>>
  /** They run one after the other in the same folder. */
  readonly run: readonly LinuxCommand[]
}

export interface RecordedRun {
  readonly argv: readonly string[]
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

export interface RecordedCase {
  readonly name: string
  readonly run: readonly RecordedRun[]
  /** Everything in the folder after the last command. An imported recording has the other cases' names as `undefined`. */
  readonly files: Readonly<Record<string, string | undefined>>
}

export interface LinuxRecording {
  /** SHA-256 of the upstream archive that the recorded program was built from. */
  readonly source: string
  readonly cases: readonly RecordedCase[]
}

/** Every byte is one character, so the text keeps bytes that are no UTF-8. */
export async function bytesText(bytes: Uint8Array): Promise<string> {
  if (bytes.length <= LONGEST_TEXT)
    return Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)))
  return `${bytes.length} bytes, sha256 ${digest.toHex()}`
}

export async function describeFile(
  mode: number,
  modifiedSeconds: number,
  bytes: Uint8Array,
): Promise<string> {
  const time = modifiedSeconds < RUN_TIME_SECONDS ? ` time ${modifiedSeconds}` : ""
  return `file ${(mode & 0o7777).toString(8)}${time} ${JSON.stringify(await bytesText(bytes))}`
}

export const describeLink = (target: string) => `link ${target}`

export function fixtureContent(fixture: Exclude<Fixture, { readonly link: string }>) {
  const { text, mode } =
    typeof fixture === "string" || fixture instanceof Uint8Array
      ? { text: fixture, mode: 0o644 }
      : fixture
  return { bytes: typeof text === "string" ? new TextEncoder().encode(text) : text, mode }
}

export const isLink = (fixture: Fixture): fixture is { readonly link: string } =>
  typeof fixture === "object" && "link" in fixture

type Files = Awaited<ReturnType<Runtime["filesystem"]["root"]>>

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"))

/** The runtime's own calls make entries that belong to the programs' user, a root handle's don't. */
async function createFixtures(
  { filesystem }: Runtime,
  files: Files,
  { files: fixtures = {} }: LinuxCase,
) {
  await filesystem.remove(CASE_FOLDER)
  await filesystem.mkdirp(CASE_FOLDER)
  const time = BigInt(FIXTURE_TIME_SECONDS) * 1_000_000_000n
  for (const [name, fixture] of Object.entries(fixtures)) {
    const path = `${CASE_FOLDER}/${name}`
    await filesystem.mkdirp(parentOf(path))
    if (isLink(fixture)) {
      await files.symlink(fixture.link, path)
      continue
    }
    const { bytes, mode } = fixtureContent(fixture)
    await filesystem.writeFile(path, bytes)
    await files.chmod(path, mode)
    await files.setTimes(path, { atimeNs: time, mtimeNs: time })
  }
}

async function namesIn(files: Files, folder: string): Promise<string[]> {
  const names: string[] = []
  for await (const page of files.readdir(folder)) {
    for (const { name } of page) names.push(new TextDecoder().decode(name))
  }
  return names
}

async function describeTree(files: Files): Promise<Record<string, string>> {
  const tree: Record<string, string> = {}
  const folders = [""]
  for (const folder of folders) {
    for (const name of await namesIn(files, CASE_FOLDER + folder)) {
      const path = `${folder}/${name}`
      const stat = await files.stat(CASE_FOLDER + path, { follow: false })
      if (stat.kind === "directory") {
        folders.push(path)
        tree[path.slice(1)] = "folder"
        continue
      }
      tree[path.slice(1)] =
        stat.kind === "symlink"
          ? describeLink(await bytesText(await files.readlink(CASE_FOLDER + path)))
          : await describeFile(
              stat.mode,
              Number(stat.mtimeNs / 1_000_000_000n),
              (await files.readFile(CASE_FOLDER + path, { maxBytes: Number(stat.size) })).bytes,
            )
    }
  }
  return tree
}

/** Sorted, so that the order in which a folder lists its names doesn't count. */
export function sortedTree(tree: Readonly<Record<string, string>>): Record<string, string> {
  const entries = Object.entries(tree)
  entries.sort(([left], [right]) => (left < right ? -1 : 1))
  return Object.fromEntries(entries)
}

export const recordedRun = async (
  { argv }: LinuxCommand,
  status: number,
  { stdout, stderr }: Pick<Execution, "stdout" | "stderr">,
): Promise<RecordedRun> => ({
  argv,
  status,
  stdout: await bytesText(stdout),
  stderr: await bytesText(stderr),
})

async function runCommand(session: FamilyAcceptanceSession, command: LinuxCommand) {
  const { argv, stdin, env } = command
  const result = await session.exec({
    executable: `/usr/bin/${argv[0]}`,
    // Without a launcher a program gets its path as `argv[0]`, on both sides.
    argv: [`/usr/bin/${argv[0]}`].concat(argv.slice(1)),
    cwd: CASE_FOLDER,
    env: { ...CASE_ENVIRONMENT, ...env },
    stdin,
  })
  const { exit } = result
  assert(exit.kind === "exited", `${argv.join(" ")}: ${JSON.stringify(exit)}`)
  return recordedRun(command, exit.code, result)
}

async function replayCase(
  session: FamilyAcceptanceSession,
  files: Files,
  item: LinuxCase,
): Promise<RecordedCase> {
  await createFixtures(session.runtime, files, item)
  const run: RecordedRun[] = []
  for (const command of item.run) run.push(await runCommand(session, command))
  return { name: item.name, run, files: sortedTree(await describeTree(files)) }
}

async function replay(
  session: FamilyAcceptanceSession,
  cases: readonly LinuxCase[],
  recording: LinuxRecording,
) {
  const files = await session.runtime.filesystem.root("/")
  const different: string[] = []
  try {
    for (const [index, item] of cases.entries()) {
      const actual = JSON.stringify(await replayCase(session, files, item))
      const expected = JSON.stringify(recording.cases[index])
      if (actual !== expected) different.push(`Waffle: ${actual}\nLinux:  ${expected}`)
    }
  } finally {
    await files.close()
  }
  assert(!different.length, `${different.length} cases differ from Linux\n${different.join("\n")}`)
}

interface NamedCommands {
  readonly name: string
  readonly run: readonly { readonly argv: readonly string[] }[]
}

const commandsOf = (cases: readonly NamedCommands[]) =>
  JSON.stringify(cases.map(({ name, run }) => [name, run.map(({ argv }) => argv)]))

/** Refuses a recording of another upstream version or of other cases. */
export function linuxAcceptance(
  family: CanonicalFamily,
  cases: readonly LinuxCase[],
  recording: LinuxRecording,
  source: string,
): FamilyAcceptanceCase {
  return {
    name: `${family} answers ${cases.length} cases as on Linux`,
    family,
    run: async (session) => {
      assert(recording.source === source, "Record the cases again with the pinned source")
      assert(cases.length > 0, "No cases")
      assert(commandsOf(cases) === commandsOf(recording.cases), "Record the changed cases again")
      await replay(session, cases, recording)
    },
  }
}
