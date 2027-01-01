import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { relative, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  EntryKind,
  fixtureTree,
  unmodifiedCases,
  type FixtureEntry,
  type UnmodifiedCase,
} from "../fixtures/unmodified-cases.ts"
import {
  buildNativeProgram,
  nativeOracleEnvironment,
} from "../../../tools/native-program-oracle.ts"
import { sourceIdentity } from "../../../tools/program-locales/patch.ts"
import { UUCORE_VERSION } from "../../../tools/program-locales/selection.ts"
import {
  bytesText,
  CASE_FOLDER,
  changedPaths,
  describeDirectory,
  describeFile,
  describeLink,
  isReadable,
  observationsPath,
  type Observation,
  type RecordedCase,
  type Recording,
  type Tree,
} from "../tests/helpers/unmodified-observation.ts"

// Records what the same uutils commands do on Linux, and where the GNU coreutils of this machine
// differ. Run it after changing the cases or the pinned revision, not as root.
const GNU_FOLDER = "/usr/bin"
const CASE_TIMEOUT_MS = 10_000
const workspaceRoot = resolve(import.meta.dirname, "../../..")

function create(path: string, entry: FixtureEntry) {
  if (entry.kind === EntryKind.LINK) return symlinkSync(entry.target, path)
  if (entry.kind === EntryKind.DIRECTORY) mkdirSync(path)
  else writeFileSync(path, entry.text)
  chmodSync(path, entry.mode)
}

function describeEntry(path: string): string {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return describeLink(readlinkSync(path))
  if (stat.isDirectory()) return describeDirectory(stat.mode)
  return describeFile(stat.mode, stat.nlink, isReadable(stat.mode) ? readFileSync(path) : undefined)
}

/** Node's own recursive listing would also list what linked folders hold. */
function snapshot(root: string): Tree {
  const tree: Record<string, string> = {}
  const folders = [root]
  for (const folder of folders) {
    for (const name of readdirSync(folder)) {
      const path = resolve(folder, name)
      const text = describeEntry(path)
      tree[relative(root, path)] = text
      if (text.startsWith(EntryKind.DIRECTORY)) folders.push(path)
    }
  }
  return tree
}

function removeCase(root: string) {
  for (const [name, entry] of Object.entries(fixtureTree)) {
    const isKept = lstatSync(resolve(root, name), { throwIfNoEntry: false })?.isDirectory()
    if (entry.kind === EntryKind.DIRECTORY && isKept) chmodSync(resolve(root, name), 0o755)
  }
  rmSync(root, { recursive: true, force: true })
}

function observe(folder: string, item: UnmodifiedCase): Observation {
  const root = mkdtempSync(resolve(tmpdir(), "unmodified-"))
  try {
    for (const [name, entry] of Object.entries(fixtureTree)) create(resolve(root, name), entry)
    const before = snapshot(root)
    const [command, ...args] = item.argv
    const program = resolve(folder, command)
    const closed = (item.closed ?? []).map((descriptor) => `${descriptor}>&-`)
    const closing = ["-c", `exec -a "$0" "$@" ${closed.join(" ")}`, command, program]
    const run = spawnSync(
      item.closed ? "bash" : program,
      item.closed ? closing.concat(args) : args,
      {
        argv0: item.closed ? "bash" : command,
        cwd: root,
        env: nativeOracleEnvironment,
        input: item.stdin ?? "",
        timeout: CASE_TIMEOUT_MS,
      },
    )
    assert.equal(run.error, undefined, item.argv.join(" "))
    assert.ok(run.status !== null, `${item.argv.join(" ")} ended by ${run.signal}`)
    return {
      status: run.status,
      stdout: bytesText(run.stdout).replaceAll(root, CASE_FOLDER),
      stderr: bytesText(run.stderr).replaceAll(root, CASE_FOLDER),
      changed: changedPaths(before, snapshot(root)),
    }
  } finally {
    removeCase(root)
  }
}

function nativeFolder(): string {
  if (process.argv[2]) return resolve(process.argv[2])
  const build = {
    cwd: workspaceRoot,
    cargoArgs: ["-p", "waffle-coreutils-unmodified", "--bins"],
    targetDirectory: resolve(workspaceRoot, ".build/native-oracle/coreutils"),
    binary: "tee",
  }
  return resolve(buildNativeProgram(build), "..")
}

assert.notEqual(process.getuid?.(), 0, "Root passes every check of rights")
process.umask(0o022)
const uutilsFolder = nativeFolder()
const cases = unmodifiedCases.map((item): RecordedCase => {
  const uutils = observe(uutilsFolder, item)
  const gnu = observe(GNU_FOLDER, item)
  return { argv: item.argv, uutils, ...(isDeepStrictEqual(uutils, gnu) ? {} : { gnu }) }
})
const version = execFileSync(resolve(GNU_FOLDER, "tee"), ["--version"], { encoding: "utf8" })
const recording: Recording = {
  revision: sourceIdentity(UUCORE_VERSION.GIT).revision,
  gnu: version.split("\n")[0]!,
  cases,
}
writeFileSync(observationsPath, `${JSON.stringify(recording, null, 2)}\n`)
console.log(`${cases.length} cases, ${cases.filter((item) => item.gnu).length} differ from GNU`)
