/**
 * Records what the upstream program answers on Linux.
 * Usage: bun scripts/record-linux-cases.ts CASES.ts RECORDING.json SOURCE_SHA256 NAME=NATIVE_PROGRAM...
 * CASES.ts exports `cases`. Build each native program from the pinned source, with the options of the WASI build.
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
import { dirname, join, relative, resolve } from "node:path"
import { setTimeout } from "node:timers/promises"
import {
  bytesText,
  CASE_ENVIRONMENT,
  CASE_FOLDER,
  describeFile,
  describeLink,
  FIXTURE_TIME_SECONDS,
  fixtureContent,
  isLink,
  recordedRun,
  sortedTree,
  type Fixture,
  type LinuxCase,
  type LinuxCommand,
  type LinuxRecording,
  type RecordedCase,
  type RecordedRun,
} from "../tools/acceptance/linux-cases.ts"

const COMMAND_TIMEOUT_MS = 60_000
const FOLDER_WAIT_MS = 120_000
const FOLDER_POLL_MS = 20

function create(name: string, fixture: Fixture) {
  const path = join(CASE_FOLDER, name)
  mkdirSync(dirname(path), { recursive: true })
  if (isLink(fixture)) return symlinkSync(fixture.link, path)
  const { bytes, mode } = fixtureContent(fixture)
  writeFileSync(path, bytes)
  chmodSync(path, mode)
  utimesSync(path, FIXTURE_TIME_SECONDS, FIXTURE_TIME_SECONDS)
}

async function describe(path: string): Promise<string> {
  const stat = lstatSync(path)
  if (stat.isDirectory()) return "folder"
  if (stat.isSymbolicLink())
    return describeLink(await bytesText(readlinkSync(path, { encoding: "buffer" })))
  // A case can leave a file that its owner may not read. The folder goes away after this.
  chmodSync(path, stat.mode | constants.S_IRUSR)
  return describeFile(stat.mode, Math.floor(stat.mtimeMs / 1000), readFileSync(path))
}

/** One folder at a time, because a recursive `readdir` follows links to folders. */
async function describeTree() {
  const tree: Record<string, string> = {}
  const folders = [CASE_FOLDER]
  for (const folder of folders) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) folders.push(path)
      tree[relative(CASE_FOLDER, path)] = await describe(path)
    }
  }
  return sortedTree(tree)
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

async function runCommand(programs: ReadonlyMap<string, string>, command: LinuxCommand) {
  const [name, ...args] = command.argv
  const program = programs.get(name)
  assert.ok(program, `Name a native program for ${name}`)
  const [stdin, stdout, stderr] = [openPipe(), openPipe(), openPipe()]
  const child = spawn(program, args, {
    argv0: `/usr/bin/${name}`,
    cwd: CASE_FOLDER,
    env: { ...CASE_ENVIRONMENT, ...command.env },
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

async function record(
  programs: ReadonlyMap<string, string>,
  item: LinuxCase,
): Promise<RecordedCase> {
  await takeFolder()
  try {
    for (const [name, fixture] of Object.entries(item.files ?? {})) create(name, fixture)
    const run: RecordedRun[] = []
    for (const command of item.run) run.push(await runCommand(programs, command))
    return { name: item.name, run, files: await describeTree() }
  } finally {
    rmSync(CASE_FOLDER, { recursive: true, force: true })
  }
}

const [casesFile, recordingFile, source, ...named] = process.argv.slice(2)
assert.ok(casesFile && recordingFile && /^[0-9a-f]{64}$/.test(source ?? "") && named.length)
assert.notEqual(process.getuid?.(), 0, "Root passes every check of rights")
process.umask(0o022)
const programs = new Map(
  named.map((entry) => {
    const split = entry.indexOf("=")
    return [entry.slice(0, split), resolve(entry.slice(split + 1))] as const
  }),
)
const { cases } = (await import(resolve(casesFile))) as { readonly cases: readonly LinuxCase[] }
const recorded: RecordedCase[] = []
for (const item of cases) recorded.push(await record(programs, item))
const recording: LinuxRecording = { source: source!, cases: recorded }
writeFileSync(recordingFile, `${JSON.stringify(recording, null, 2)}\n`)
console.log(`${recorded.length} cases recorded`)
