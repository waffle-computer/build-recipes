/**
 * Records what the upstream program answers on Linux.
 * Usage: bun scripts/record-linux-cases.ts CASES.ts RECORDING.json SOURCE_SHA256 NAME=NATIVE_PROGRAM...
 * CASES.ts exports `cases`. Build each native program from the pinned source, with the options of the WASI build.
 * A case for a shell names the shell too, and the shell finds the named programs in its PATH.
 */
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import {
  chmodSync,
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout } from "node:timers/promises"
import {
  CASE_FOLDER,
  definitionOf,
  describeFolder,
  environmentOf,
  FIXTURE_TIME_SECONDS,
  fixturesOf,
  recordedRun,
  type CaseFolder,
  type Entry,
  type LinuxCase,
  type LinuxCommand,
  type LinuxRecording,
  type RecordedCase,
  type RecordedRun,
} from "../tools/acceptance/linux-cases.ts"

const COMMAND_TIMEOUT_MS = 60_000
const FOLDER_WAIT_MS = 120_000
const FOLDER_POLL_MS = 20

/** Paths are texts with one character for each byte. */
const placeOf = (path: string) => Buffer.from(`${CASE_FOLDER}/${path}`, "latin1")

function createFixtures({ fixtures, folders }: ReturnType<typeof fixturesOf>) {
  for (const path of folders) mkdirSync(placeOf(path), { recursive: true })
  for (const { path, link, bytes, mode } of fixtures) {
    if (link) {
      symlinkSync(Buffer.from(link), placeOf(path))
      lutimesSync(placeOf(path), FIXTURE_TIME_SECONDS, FIXTURE_TIME_SECONDS)
      continue
    }
    writeFileSync(placeOf(path), bytes)
    chmodSync(placeOf(path), mode)
    utimesSync(placeOf(path), FIXTURE_TIME_SECONDS, FIXTURE_TIME_SECONDS)
  }
  // A new file changes the time of its folder, so the folders come last.
  for (const path of folders) utimesSync(placeOf(path), FIXTURE_TIME_SECONDS, FIXTURE_TIME_SECONDS)
}

const KINDS: ReadonlyMap<number, Entry["kind"]> = new Map([
  [constants.S_IFREG, "file"],
  [constants.S_IFDIR, "directory"],
  [constants.S_IFLNK, "symlink"],
  [constants.S_IFIFO, "fifo"],
  [constants.S_IFCHR, "device"],
  [constants.S_IFBLK, "device"],
  [constants.S_IFSOCK, "socket"],
])

function statOf(path: string): Entry {
  const { dev, ino, mode, mtimeNs, size } = lstatSync(placeOf(path), { bigint: true })
  const kind = KINDS.get(Number(mode) & constants.S_IFMT)
  assert.ok(kind)
  return { kind, dev, ino, mode: Number(mode), mtimeNs, size }
}

/** A case can leave what its owner may not read. It is described already, and goes away after this. */
function readable(path: string): Buffer {
  const place = placeOf(path)
  chmodSync(place, statOf(path).mode | constants.S_IRWXU)
  return place
}

const caseFolder: CaseFolder = {
  names: async (path) => readdirSync(readable(path), { encoding: "buffer" }),
  stat: async (path) => statOf(path),
  readlink: async (path) => readlinkSync(placeOf(path), { encoding: "buffer" }),
  read: async (path) => readFileSync(readable(path)),
}

/** Bun would give the program a regular file or a socket, and a program can tell. Waffle gives it pipes. */
function openPipe() {
  const folder = mkdtempSync(join(tmpdir(), "record-linux-cases-"))
  const path = join(folder, "pipe")
  execFileSync("mkfifo", [path])
  // Opened for both, neither end waits for the other.
  const both = openSync(path, constants.O_RDWR)
  const pipe = { read: openSync(path, "r"), write: openSync(path, "w") }
  closeSync(both)
  rmSync(folder, { recursive: true })
  return pipe
}

const readAll = async (fd: number) =>
  Buffer.concat(await Array.fromAsync<Buffer>(createReadStream("", { fd })))

function writeAll(fd: number, bytes: string | Uint8Array) {
  const input = createWriteStream("", { fd })
  // The program may end before it has read everything.
  input.on("error", ({ code }: NodeJS.ErrnoException) => assert.equal(code, "EPIPE"))
  input.end(bytes)
}

interface NamedPrograms {
  readonly files: ReadonlyMap<string, string>
  /** A folder with a link to each. */
  readonly folder: string
}

function linkPrograms(files: ReadonlyMap<string, string>): NamedPrograms {
  const folder = mkdtempSync(join(tmpdir(), "record-linux-cases-programs-"))
  for (const [name, file] of files) symlinkSync(file, join(folder, name))
  return { files, folder }
}

async function runCommand({ files, folder }: NamedPrograms, command: LinuxCommand) {
  const [name, ...args] = command.argv
  const program = files.get(name)
  assert.ok(program, `Name a native program for ${name}`)
  const env = environmentOf(command)
  const [stdin, stdout, stderr] = [openPipe(), openPipe(), openPipe()]
  const child = spawn(program, args, {
    argv0: `/usr/bin/${name}`,
    cwd: CASE_FOLDER,
    env: { ...env, PATH: `${folder}:${env.PATH}` },
    stdio: [stdin.read, stdout.write, stderr.write],
    timeout: COMMAND_TIMEOUT_MS,
    killSignal: "SIGKILL",
  })
  const exit = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>
  for (const fd of [stdin.read, stdout.write, stderr.write]) closeSync(fd)
  writeAll(stdin.write, command.stdin ?? "")
  const [out, err, [status, signal]] = await Promise.all([
    readAll(stdout.read),
    readAll(stderr.read),
    exit,
  ])
  assert.ok(status !== null, `${command.argv.join(" ")} ended by ${signal}`)
  return recordedRun(command, status, { stdout: out, stderr: err })
}

function madeFolder(): boolean {
  try {
    mkdirSync(CASE_FOLDER)
    return true
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "EEXIST")
    return false
  }
}

/** Another recording at the same time would mix its files with these, so each has the folder for one case. */
async function takeFolder() {
  const deadline = performance.now() + FOLDER_WAIT_MS
  while (!madeFolder()) {
    assert.ok(performance.now() < deadline, `Remove ${CASE_FOLDER} if no recording runs`)
    await setTimeout(FOLDER_POLL_MS)
  }
}

async function record(programs: NamedPrograms, item: LinuxCase): Promise<RecordedCase> {
  const start = fixturesOf(item)
  await takeFolder()
  const started = Date.now()
  try {
    createFixtures(start)
    const run: RecordedRun[] = []
    for (const command of item.run) run.push(await runCommand(programs, command))
    const files = await describeFolder(caseFolder, started)
    return { name: item.name, definition: await definitionOf(item), run, files }
  } finally {
    rmSync(CASE_FOLDER, { recursive: true, force: true })
  }
}

const [casesFile, recordingFile, source, ...named] = process.argv.slice(2)
assert.ok(casesFile && recordingFile && /^[0-9a-f]{64}$/.test(source ?? "") && named.length)
assert.notEqual(process.getuid?.(), 0, "Root passes every check of rights")
process.umask(0o022)
const programs = linkPrograms(
  new Map(
    named.map((entry) => {
      const split = entry.indexOf("=")
      return [entry.slice(0, split), resolve(entry.slice(split + 1))] as const
    }),
  ),
)
const { cases } = (await import(resolve(casesFile))) as { readonly cases: readonly LinuxCase[] }
const recorded: RecordedCase[] = []
try {
  for (const item of cases) recorded.push(await record(programs, item))
} finally {
  rmSync(programs.folder, { recursive: true })
}
const recording: LinuxRecording = { source: source!, cases: recorded }
writeFileSync(recordingFile, `${JSON.stringify(recording, null, 2)}\n`)
console.log(`${recorded.length} cases recorded`)
