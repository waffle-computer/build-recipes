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
/** The time of every file, folder and link that a case starts with. A program that keeps a file's time shows it. */
export const FIXTURE_TIME_SECONDS = 1_767_323_045
/** The clock that gives files their time can be this far from the one that measures the run. */
const CLOCK_SLACK_MS = 1000
const NS_PER_MS = 1_000_000n
/** A longer text is recorded as its length and hash. */
const LONGEST_TEXT = 4000
const RIGHTS = 0o7777

export type Fixture =
  | string
  | Uint8Array
  | { readonly link: string | Uint8Array }
  | { readonly text: string | Uint8Array; readonly mode: number }

export interface LinuxCommand {
  /** The first word is the name of a program in `/usr/bin`. */
  readonly argv: readonly [string, ...string[]]
  readonly stdin?: string | Uint8Array
  readonly env?: Readonly<Record<string, string>>
}

export interface LinuxCase {
  readonly name: string
  /**
   * Paths below the case's folder. A folder comes with its first file. The last name of a path can have bytes that are
   * no UTF-8: write such files as pairs.
   */
  readonly files?:
    | Readonly<Record<string, Fixture>>
    | readonly (readonly [path: string | Uint8Array, fixture: Fixture])[]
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
  /** What `definitionOf` gives for the case that was recorded. */
  readonly definition: string
  readonly run: readonly RecordedRun[]
  /** Path and description of everything in the folder after the last command. */
  readonly files: readonly (readonly string[])[]
}

export interface LinuxRecording {
  /** SHA-256 of the upstream archive that the recorded program was built from. */
  readonly source: string
  readonly cases: readonly RecordedCase[]
}

/** Every byte is one character, so the text keeps bytes that are no UTF-8. Paths are such texts too. */
export const textOf = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")
const bytesOf = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0))
const encode = (text: string | Uint8Array) =>
  typeof text === "string" ? new TextEncoder().encode(text) : text

async function hashOf(bytes: Uint8Array): Promise<string> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))).toHex()
}

/** A summary starts with a character that is no byte, so no program can print one. */
async function recordedText(bytes: Uint8Array): Promise<string> {
  if (bytes.length <= LONGEST_TEXT) return textOf(bytes)
  return `…${bytes.length} bytes, sha256 ${await hashOf(bytes)}`
}

function contentOf(fixture: Fixture) {
  if (typeof fixture === "string" || fixture instanceof Uint8Array)
    return { bytes: encode(fixture), mode: 0o644 }
  if ("link" in fixture) return { link: encode(fixture.link) }
  return { bytes: encode(fixture.text), mode: fixture.mode }
}

const isPlain = (path: string) => !path.split("/").some((name) => ["", ".", ".."].includes(name))

/** What a case starts with, and the folders that come with it, each after the one it is in. */
export function fixturesOf({ name, files = {} }: LinuxCase) {
  const pairs = Symbol.iterator in files ? files : Object.entries(files)
  const fixtures = pairs.map(([path, fixture]) => ({
    path: textOf(encode(path)),
    ...contentOf(fixture),
  }))
  const paths = new Set(fixtures.map(({ path }) => path))
  const folders = new Set([""])
  for (const path of paths) {
    assert(isPlain(path), `${name}: not a plain path: ${path}`)
    for (const { index } of path.matchAll(/\//g)) folders.add(path.slice(0, index))
  }
  const isFree = paths.size === fixtures.length && paths.isDisjointFrom(folders)
  assert(isFree, `${name}: two fixtures are in the same place`)
  return { fixtures, folders: Array.from(folders) }
}

export const environmentOf = ({ env }: LinuxCommand) => ({ ...CASE_ENVIRONMENT, ...env })

/** A hash of all that a case gives to its programs. A recording of anything else is no evidence. */
export async function definitionOf(item: LinuxCase): Promise<string> {
  const { fixtures, folders } = fixturesOf(item)
  const files = fixtures.map(async ({ path, link, bytes, mode }) =>
    link ? [path, await hashOf(link)] : [path, await hashOf(bytes), mode],
  )
  const run = item.run.map(async (command) => [
    command.argv,
    await hashOf(encode(command.stdin ?? "")),
    environmentOf(command),
  ])
  const start = [FIXTURE_TIME_SECONDS, folders, await Promise.all(files)]
  return hashOf(encode(JSON.stringify([item.name, start, await Promise.all(run)])))
}

export interface Entry {
  readonly kind: "file" | "directory" | "symlink" | "fifo" | "device" | "socket"
  readonly dev: bigint
  readonly ino: bigint
  readonly mode: number
  readonly mtimeNs: bigint
  readonly size: bigint
}

/** The case's folder after a run, on Linux or on Waffle. The folder's own path is empty. */
export interface CaseFolder {
  names(folder: string): Promise<readonly Uint8Array[]>
  stat(path: string): Promise<Entry>
  readlink(path: string): Promise<Uint8Array>
  read(path: string, size: bigint): Promise<Uint8Array>
}

/** Reading comes after all else, because the recorder has to give itself rights for it. */
export async function describeFolder(
  folder: CaseFolder,
  startedMs: number,
): Promise<RecordedCase["files"]> {
  const first = BigInt(startedMs - CLOCK_SLACK_MS) * NS_PER_MS
  const last = BigInt(Date.now() + CLOCK_SLACK_MS) * NS_PER_MS
  const entries: (Entry & { readonly path: string })[] = []
  const folders = [""]
  for (const parent of folders) {
    for (const name of await folder.names(parent)) {
      const path = parent ? `${parent}/${textOf(name)}` : textOf(name)
      const entry = await folder.stat(path)
      entries.push({ ...entry, path })
      if (entry.kind === "directory") folders.push(path)
    }
  }
  // The order in which a folder lists its names doesn't count.
  entries.sort((left, right) => (left.path < right.path ? -1 : 1))

  const firstNames = new Map<string, string>()
  const describe = async ({
    path,
    kind,
    dev,
    ino,
    mode,
    mtimeNs,
    size,
  }: (typeof entries)[number]) => {
    const inode = `${dev}:${ino}`
    const firstName = firstNames.get(inode)
    if (firstName !== undefined) return `same file as ${firstName}`
    firstNames.set(inode, path)
    const time = mtimeNs >= first && mtimeNs <= last ? "" : ` time ${mtimeNs}`
    const head = `${kind} ${(mode & RIGHTS).toString(8)}${time}`
    if (kind === "symlink") return `${head} ${JSON.stringify(textOf(await folder.readlink(path)))}`
    // Opening a FIFO would wait for somebody at its other end.
    if (kind !== "file") return head
    return `${head} ${JSON.stringify(await recordedText(await folder.read(path, size)))}`
  }
  const files: [string, string][] = []
  for (const entry of entries) files.push([entry.path, await describe(entry)])
  return files
}

type Files = Awaited<ReturnType<Runtime["filesystem"]["root"]>>

const placeOf = (path: string) => bytesOf(`${CASE_FOLDER}/${path}`)

/**
 * The runtime's own calls make entries that belong to the programs' user, a root handle's don't. Only a root handle
 * takes every name, so it moves the new file to its place.
 */
async function createFixtures({ filesystem }: Runtime, files: Files, item: LinuxCase) {
  const { fixtures, folders } = fixturesOf(item)
  const utf8 = new TextDecoder("utf-8", { fatal: true })
  const time = BigInt(FIXTURE_TIME_SECONDS * 1000) * NS_PER_MS
  const times = { atimeNs: time, mtimeNs: time }
  const made = `${CASE_FOLDER}.new`
  await filesystem.remove(CASE_FOLDER)
  for (const path of folders) await filesystem.mkdirp(utf8.decode(placeOf(path)))
  for (const { path, link, bytes, mode } of fixtures) {
    if (link) {
      await files.symlink(link, placeOf(path))
      await files.setTimes(placeOf(path), times, { follow: false })
      continue
    }
    await filesystem.writeFile(made, bytes)
    await files.chmod(made, mode)
    await files.setTimes(made, times)
    await files.rename(made, placeOf(path))
  }
  // A new file changes the time of its folder, so the folders come last.
  for (const path of folders) await files.setTimes(placeOf(path), times)
}

function caseFolder(files: Files): CaseFolder {
  return {
    names: async (path) =>
      (await Array.fromAsync(files.readdir(placeOf(path)))).flat().map(({ name }) => name),
    stat: (path) => files.stat(placeOf(path), { follow: false }),
    readlink: (path) => files.readlink(placeOf(path)),
    read: async (path, size) =>
      (await files.readFile(placeOf(path), { maxBytes: Number(size) })).bytes,
  }
}

export const recordedRun = async (
  { argv }: LinuxCommand,
  status: number,
  { stdout, stderr }: Pick<Execution, "stdout" | "stderr">,
): Promise<RecordedRun> => ({
  argv,
  status,
  stdout: await recordedText(stdout),
  stderr: await recordedText(stderr),
})

async function runCommand(session: FamilyAcceptanceSession, command: LinuxCommand) {
  const { argv, stdin } = command
  const result = await session.exec({
    executable: `/usr/bin/${argv[0]}`,
    // Without a launcher a program gets its path as `argv[0]`, on both sides.
    argv: [`/usr/bin/${argv[0]}`].concat(argv.slice(1)),
    cwd: CASE_FOLDER,
    env: environmentOf(command),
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
  const started = Date.now()
  await createFixtures(session.runtime, files, item)
  const run: RecordedRun[] = []
  for (const command of item.run) run.push(await runCommand(session, command))
  const left = await describeFolder(caseFolder(files), started)
  return { name: item.name, definition: await definitionOf(item), run, files: left }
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
      const definitions = await Promise.all(cases.map(definitionOf))
      const recorded = recording.cases.map(({ definition }) => definition)
      assert(definitions.join() === recorded.join(), "Record the changed cases again")
      await replay(session, cases, recording)
    },
  }
}
