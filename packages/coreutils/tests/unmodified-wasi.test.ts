import assert from "node:assert/strict"
import { test } from "bun:test"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import {
  EntryKind,
  fixtureTree,
  unmodifiedCases,
  type UnmodifiedCase,
} from "../fixtures/unmodified-cases.ts"
import { closed } from "../../../tools/acceptance/launch.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import {
  withProgramAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { sourceIdentity } from "../../../tools/program-locales/patch.ts"
import { UUCORE_VERSION, unmodifiedCoreutils } from "../../../tools/program-locales/selection.ts"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"
import {
  bytesText,
  CASE_FOLDER,
  changedPaths,
  describeDirectory,
  describeFile,
  describeLink,
  isReadable,
  readRecording,
  type Observation,
  type Tree,
} from "./helpers/unmodified-observation.ts"

const STDOUT = 1
const UMASK = 0o022
const HANG_MS = 300_000
type Files = Awaited<ReturnType<Runtime["filesystem"]["root"]>>

const recording = readRecording()

/** The runtime's own calls make entries that belong to the programs' user, a root handle's don't. */
async function create(runtime: Runtime, files: Files) {
  await runtime.filesystem.mkdirp(CASE_FOLDER)
  for (const [name, entry] of Object.entries(fixtureTree)) {
    const path = `${CASE_FOLDER}/${name}`
    if (entry.kind === EntryKind.LINK) await files.symlink(entry.target, path)
    if (entry.kind === EntryKind.DIRECTORY) await runtime.filesystem.mkdirp(path)
    if (entry.kind === EntryKind.FILE) await runtime.filesystem.writeFile(path, entry.text)
    if (entry.kind !== EntryKind.LINK) await files.chmod(path, entry.mode)
  }
}

async function describeEntry(files: Files, path: string): Promise<string> {
  const stat = await files.stat(path, { follow: false })
  if (stat.kind === "symlink") return describeLink(bytesText(await files.readlink(path)))
  if (stat.kind === "directory") return describeDirectory(stat.mode)
  const bytes = isReadable(stat.mode) ? (await files.readFile(path)).bytes : undefined
  return describeFile(stat.mode, Number(stat.nlink), bytes)
}

async function childPaths(files: Files, folder: string): Promise<string[]> {
  const paths: string[] = []
  for await (const page of files.readdir(folder)) {
    for (const entry of page) paths.push(`${folder}/${Buffer.from(entry.name).toString()}`)
  }
  return paths
}

async function snapshot(files: Files): Promise<Tree> {
  const tree: Record<string, string> = {}
  const folders = [CASE_FOLDER]
  for (const folder of folders) {
    for (const path of await childPaths(files, folder)) {
      const text = await describeEntry(files, path)
      tree[path.slice(CASE_FOLDER.length + 1)] = text
      if (text.startsWith(EntryKind.DIRECTORY)) folders.push(path)
    }
  }
  return tree
}

async function observe(
  session: FamilyAcceptanceSession,
  files: Files,
  item: UnmodifiedCase,
): Promise<Observation> {
  await session.filesystem.remove(CASE_FOLDER)
  await create(session.runtime, files)
  const before = await snapshot(files)
  const result = await session.exec({
    executable: `/usr/bin/${item.argv[0]}`,
    argv: item.argv,
    cwd: CASE_FOLDER,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
    stdin: item.stdin,
    umask: UMASK,
    redirects: item.closedStdout ? closed(STDOUT) : [],
  })
  assert.equal(result.exit.kind, "exited", `${item.argv.join(" ")}: ${JSON.stringify(result.exit)}`)
  return {
    status: result.exit.code,
    stdout: bytesText(result.stdout),
    stderr: bytesText(result.stderr),
    changed: changedPaths(before, await snapshot(files)),
  }
}

test("the recording has every case, and every command has some", () => {
  assert.equal(recording.revision, sourceIdentity(UUCORE_VERSION.GIT).revision)
  assert.deepEqual(
    recording.cases.map((item) => item.argv),
    unmodifiedCases.map((item) => item.argv),
  )
  const commands = Array.from(new Set(unmodifiedCases.map((item) => item.argv[0])))
  commands.sort()
  assert.deepEqual(commands, Array.from(unmodifiedCoreutils))
})

test(
  "every command does what the same uutils does on Linux, except where a case says so",
  async () => {
    const runtime = createRuntime()
    const packages = [loadCoreutilsPrograms({ only: unmodifiedCoreutils })]
    try {
      await withProgramAcceptance(
        { runtime, packages, launcher: launcherPackage() },
        async (session) => {
          const files = await runtime.filesystem.root("/")
          const different: unknown[] = []
          for (const [index, item] of unmodifiedCases.entries()) {
            const actual = await observe(session, files, item)
            const expected = { ...recording.cases[index]!.uutils, ...item.inWaffle }
            if (!Bun.deepEquals(actual, expected))
              different.push({ argv: item.argv, actual, expected })
          }
          await files.close()
          console.log(`${unmodifiedCases.length} cases, ${different.length} different`)
          assert.deepEqual(different, [])
        },
      )
    } finally {
      await runtime.dispose()
    }
  },
  HANG_MS,
)
