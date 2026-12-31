import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectBytes,
  expectExecution,
  expectExit,
  stdinCommandRequest,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

const family = FAMILY.SED_GNU
const folder = "/tmp/sed-gnu/café"
const file = folder + "/note"
const other = folder + "/other"
const edit = commandRequest([family, "-i", "s/old/new/", "note"], folder, { PWD: "/forged" })

async function editLink(session: FamilyAcceptanceSession) {
  const { filesystem } = session
  await filesystem.mkdirp(folder)
  await filesystem.writeFile(file, "old\n")
  const root = await filesystem.root("/")
  try {
    await root.link(file, other)
    const before = await root.stat(file)
    expectExecution(await session.exec(edit), 0, "")
    const after = await root.stat(file)
    assert(after.uid === before.uid && after.gid === before.gid, "owner or group changed")
    assert(after.ino !== before.ino && (await root.stat(other)).ino === before.ino, "wrong inode")
    expectBytes((await root.readFile(file)).bytes, "new\n", file)
    expectBytes((await root.readFile(other)).bytes, "old\n", other)
  } finally {
    await root.close()
  }
}

async function readOnlyFolder(session: FamilyAcceptanceSession) {
  const dir = "/tmp/sed-gnu/read-only"
  await session.filesystem.mkdirp(dir)
  const root = await session.filesystem.root("/")
  try {
    await session.filesystem.writeFile(dir + "/note", "old\n")
    await root.chmod(dir, 0o555)
    const result = await session.exec({ ...edit, cwd: dir })
    expectExit(result.exit, 4)
    expectBytes(result.stdout, "", "stdout")
    // The six random characters are different on every run, including on Linux.
    const message = new TextDecoder().decode(result.stderr)
    assert(/couldn't open temporary file \.\/sed.{6}: Permission denied\n$/.test(message), message)
    expectBytes((await root.readFile(dir + "/note")).bytes, "old\n", "original")
    assert((await Array.fromAsync(root.readdir(dir))).flat().length === 1, "temporary file left")
  } finally {
    await root.chmod(dir, 0o755)
    await root.close()
  }
}

async function execute(session: FamilyAcceptanceSession) {
  const run = (script: string, input: string) =>
    session.exec(stdinCommandRequest([family, script], input))
  expectExecution(await run("e printf 'before\\n'", "after\n"), 0, "before\nafter\n")
  expectExecution(await run("s/^/printf %s /e", "word\n"), 0, "word\n")
}

export const sedGnuAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(family, cases, recording, lock.upstream.archiveSha256),
  { family, name: "replace one hard link and keep the owner and group", run: editLink },
  { family, name: "refuse an edit in a read-only folder", run: readOnlyFolder },
  { family, name: "run e and s///e with /bin/sh", needs: [FAMILY.DASH], run: execute },
]
