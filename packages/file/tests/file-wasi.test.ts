import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { test } from "bun:test"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import {
  commandRequest,
  expectExecution,
  runFamilyAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import {
  SpecialFile,
  SPECIAL_FILES_PROGRAM,
  specialFilesPackage,
} from "../../../tools/acceptance/special-files-guest.ts"
import { fileLinuxCases } from "../../../tools/browser/file-acceptance.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { describePayloadArchive } from "../../../tools/payloads/archive.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { database, prepareSource, root } from "../scripts/source.ts"

const family = FAMILY.FILE
const TEST_FILE = ".testfile"
const UPSTREAM_TEST_COUNT = 83
const FOLDER = "/upstream"
/** `FILE_MAGICSIZE` in upstream's `file.h`. */
const MAGIC_ENTRY_BYTES = 432
const SPECIAL_FOLDER = "/special"
const TEST_LIMIT_MS = 180_000

async function mountDatabase(runtime: Runtime) {
  const { payloads } = admitProgramArtifacts(root, {
    family,
    requireCompanions: true,
    requireWasiLibcNotice: true,
  })
  const [payload] = payloads
  assert.ok(payload)
  const { files } = describePayloadArchive(readFileSync(join(root, payload.path)), payload.filename)
  assert.deepEqual(Array.from(files.keys()), ["magic.mgc"])
  await runtime.filesystem.mkdirp(payload.mountPath)
  for (const [member, bytes] of files) {
    assert.equal(sha256Hex(bytes), database.sha256)
    await runtime.filesystem.writeFile(join(payload.mountPath, member), bytes)
  }
}

async function copyFolder({ filesystem }: Runtime, from: string, to: string) {
  await filesystem.mkdirp(to)
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.isFile())
      await filesystem.writeFile(join(to, entry.name), readFileSync(join(from, entry.name)))
  }
}

/** What `tests/Makefile.am` does for one file, through the program instead of the library. */
function upstreamArguments(tests: string, name: string): string[] {
  const own = readdirSync(tests).filter((file) => file.startsWith(name) && file.endsWith(".magic"))
  const flags = join(tests, `${name}.flags`)
  const args = ["file", "-b", "-E"]
  if (existsSync(flags)) args.push(`-${readFileSync(flags, "utf8").trim()}`)
  if (own.length > 0) args.push("-m", own.toSorted().join(":"))
  return args.concat(name + TEST_FILE)
}

async function runUpstreamTests(session: FamilyAcceptanceSession) {
  const tests = join(await prepareSource(), "tests")
  await copyFolder(session.runtime, tests, FOLDER)
  const names = readdirSync(tests)
    .filter((file) => file.endsWith(TEST_FILE))
    .map((file) => file.slice(0, -TEST_FILE.length))
  assert.equal(names.length, UPSTREAM_TEST_COUNT)
  const different: object[] = []
  for (const name of names) {
    const expected = readFileSync(join(tests, `${name}.result`), "utf8").replace(/\n$/, "")
    const request = commandRequest(upstreamArguments(tests, name), FOLDER, { TZ: "UTC" })
    const { exit, stdout, stderr } = await session.exec(request)
    const actual = Buffer.from(stdout).toString("latin1").replace(/\n$/, "")
    if (actual === expected && exit.kind === "exited" && exit.code === 0) continue
    different.push({ name, exit, expected, actual, stderr: Buffer.from(stderr).toString() })
  }
  assert.deepEqual(different, [], `${different.length} of ${names.length} upstream tests`)
  console.log(`${names.length} upstream tests passed`)
}

function sortedEntries(bytes: Uint8Array): Buffer {
  const entries = Array.from({ length: bytes.length / MAGIC_ENTRY_BYTES }, (_, index) =>
    bytes.subarray(index * MAGIC_ENTRY_BYTES, (index + 1) * MAGIC_ENTRY_BYTES),
  )
  return Buffer.concat(entries.toSorted(Buffer.compare))
}

/**
 * The guest compiles the same entries as the machine that built the package. Upstream sorts them with a comparison that
 * calls different DER entries equal, so their order comes from the C library's `qsort`.
 */
async function compileDatabase(session: FamilyAcceptanceSession) {
  const source = join(await prepareSource(), "magic")
  await copyFolder(session.runtime, join(source, "Magdir"), "/compile/magic")
  for (const part of ["Header", "Localstuff"])
    await session.filesystem.writeFile(`/compile/magic/${part}`, readFileSync(join(source, part)))
  const compile = commandRequest(["file", "-C", "-m", "magic"], "/compile")
  expectExecution(await session.exec(compile), 0, "")
  const files = await session.filesystem.root("/")
  const read = (path: string) => files.readFile(path, { maxBytes: database.bytes })
  const compiled = await read("/compile/magic.mgc")
  const shipped = await read("/usr/share/misc/magic.mgc")
  await files.close()
  assert.equal(compiled.bytes.length, database.bytes)
  assert.ok(sortedEntries(compiled.bytes).equals(sortedEntries(shipped.bytes)))
}

/** `file` names them without opening them, or it would wait for a writer. */
async function nameSpecialFiles(session: FamilyAcceptanceSession) {
  await session.filesystem.mkdirp(SPECIAL_FOLDER)
  const make = commandRequest([basename(SPECIAL_FILES_PROGRAM)], SPECIAL_FOLDER)
  expectExecution(await session.exec(make), 0, "")
  const { FIFO, LINK, SOCKET } = SpecialFile
  const names = [FIFO, LINK, SOCKET]
  const look = commandRequest(["file", ...names], SPECIAL_FOLDER)
  const answer = `${FIFO}: fifo (named pipe)\n${LINK}: symbolic link to ${FIFO}\n${SOCKET}: socket\n`
  expectExecution(await session.exec(look), 0, answer)
  const types = commandRequest(["file", "-b", "-L", "--mime-type", ...names], SPECIAL_FOLDER)
  expectExecution(await session.exec(types), 0, "inode/fifo\ninode/fifo\ninode/socket\n")
}

/** The C library words the reason, so it differs from the recording. */
async function refuseWrongOptions(session: FamilyAcceptanceSession) {
  for (const option of ["-dash", "--no-such-option", "-m"]) {
    const { exit, stdout, stderr } = await session.exec(commandRequest(["file", option], "/"))
    assert.ok(exit.kind === "exited" && exit.code === 1, JSON.stringify(exit))
    assert.equal(stdout.length, 0)
    assert.match(Buffer.from(stderr).toString(), /option.*\nUsage: file \[/)
  }
}

test(
  "file answers as on Linux, passes upstream's tests and compiles its own database",
  async () => {
    const runtime = createRuntime()
    try {
      await mountDatabase(runtime)
      const catalog = loadStagedProgramPackage({
        name: family,
        distDir: join(root, "dist"),
        programs: artifacts.programs,
      })
      await runFamilyAcceptance({
        runtime,
        packages: [catalog, await specialFilesPackage(SPECIAL_FOLDER)],
        cases: [
          fileLinuxCases,
          { name: "upstream's own tests", family, run: runUpstreamTests },
          { name: "compiling the whole database", family, run: compileDatabase },
          { name: "a pipe, a link to it and a socket", family, run: nameSpecialFiles },
          { name: "wrong options", family, run: refuseWrongOptions },
        ],
      })
    } finally {
      await runtime.dispose()
    }
  },
  TEST_LIMIT_MS,
)
