import type { RootedFilesystem } from "@waffle-os/runtime"
import { Signal } from "../../../tools/acceptance/launch.ts"
import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectBytes,
  expectExecution,
  expectExit,
  openInput,
  stdinCommandRequest,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

const family = FAMILY.SED
const folder = "/tmp/sed/café"
const file = folder + "/note"
const other = folder + "/other"
const edit = commandRequest([family, "-i", "s/old/new/", "note"], folder, { PWD: "/forged" })

const TEMPORARY_FILE_WAIT_MS = 30_000
const SMALL_DISK_BYTES = 256 * 1024
/** Two of them fit on the small disk, one with twice the length beside it doesn't. */
const LONG_LINE_BYTES = 100_000

const textOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

async function namesIn(root: RootedFilesystem, dir: string) {
  const pages = await Array.fromAsync(root.readdir(dir))
  return pages.flat().map(({ name }) => textOf(name))
}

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

/** The C library's text for this error isn't glibc's, so a recording from Linux would differ. */
async function followLoop(session: FamilyAcceptanceSession) {
  const root = await session.filesystem.root("/")
  try {
    await root.mkdir("/tmp/sed", { recursive: true })
    await root.symlink("loop", "/tmp/sed/loop")
    const argv = [family, "--follow-symlinks", "-i", "s/old/new/", "loop"]
    const result = await session.exec(commandRequest(argv, "/tmp/sed"))
    expectExit(result.exit, 4)
    const message = textOf(result.stderr)
    assert(message.endsWith("couldn't follow symlink loop: Symbolic link loop\n"), message)
    expectBytes(await root.readlink("/tmp/sed/loop"), "loop", "link")
  } finally {
    await root.close()
  }
}

async function editFileOfRoot(session: FamilyAcceptanceSession) {
  const dir = "/tmp/sed/owners"
  await session.filesystem.mkdirp(dir)
  await session.filesystem.writeFile(dir + "/mine", "")
  const root = await session.filesystem.root("/")
  try {
    const note = await root.open(dir + "/note", { access: "write", create: true, mode: 0o644 })
    await note.write(new TextEncoder().encode("old\n"))
    await note.close()
    assert((await root.stat(dir + "/note")).uid === 0, "The file isn't root's")
    expectExecution(await session.exec({ ...edit, cwd: dir }), 0, "")
    const [mine, after] = await Promise.all([root.stat(dir + "/mine"), root.stat(dir + "/note")])
    assert(after.uid === mine.uid && after.gid === mine.gid, "The new file has another owner")
    expectBytes((await root.readFile(dir + "/note")).bytes, "new\n", "edited file")
  } finally {
    await root.close()
  }
}

async function fullDisk(session: FamilyAcceptanceSession) {
  const dir = "/tmp/sed/full"
  const { filesystem, runtime } = session
  await filesystem.mkdirp(dir)
  const disk = await runtime.mounts.mount({ at: dir, type: "tmpfs", maxBytes: SMALL_DISK_BYTES })
  const root = await filesystem.root(dir)
  const run = (script: string) =>
    session.exec(commandRequest([family, "-i.bak", script, "note"], dir))
  const line = "a".repeat(LONG_LINE_BYTES)
  try {
    await filesystem.writeFile(dir + "/note", line)
    const failed = await run("s/a/aa/g")
    expectExit(failed.exit, 4)
    // On Linux it says the same.
    const message = textOf(failed.stderr)
    const wanted = /couldn't write 200000 items to \.\/sed.{6}: No space left on device\n$/
    assert(wanted.test(message), message)
    expectBytes((await root.readFile("note")).bytes, line, "original")
    assert((await namesIn(root, ".")).join() === "note", "temporary file or backup left")
    // The unfinished file has given its room back.
    expectExecution(await run("s/a/b/"), 0, "")
    expectBytes((await root.readFile("note")).bytes, "b" + line.slice(1), "edited file")
  } finally {
    await root.close()
    await runtime.mounts.unmount(disk.id)
  }
}

/** sed waits for the line that `R` reads, with one edited line in the temporary file. */
async function interrupt(session: FamilyAcceptanceSession) {
  const dir = "/tmp/sed/interrupt"
  await session.filesystem.mkdirp(dir)
  await session.filesystem.writeFile(dir + "/note", "old\nold\n")
  const root = await session.filesystem.root("/")
  const { stdin } = openInput()
  try {
    const argv = [family, "-i", "-e", "s/old/new/", "-e", "R /dev/stdin", "note"]
    const running = session.spawn({ ...commandRequest(argv, dir), stdin })
    const deadline = performance.now() + TEMPORARY_FILE_WAIT_MS
    while ((await namesIn(root, dir)).length === 1) {
      assert(performance.now() < deadline, "No temporary file appeared")
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await running.signal(Signal.SIGINT)
    const exit = await running.exit
    assert(exit.kind === "signaled" && exit.code === Signal.SIGINT, JSON.stringify(exit))
    expectBytes((await root.readFile(dir + "/note")).bytes, "old\nold\n", "original")
    // sed handles no signals, so its temporary file stays, as on Linux.
    const names = await namesIn(root, dir)
    assert(names.length === 2 && names.some((name) => /^sed.{6}$/.test(name)), names.join())
  } finally {
    await root.close()
  }
}

async function readOnlyFolder(session: FamilyAcceptanceSession) {
  const dir = "/tmp/sed/read-only"
  await session.filesystem.mkdirp(dir)
  const root = await session.filesystem.root("/")
  try {
    await session.filesystem.writeFile(dir + "/note", "old\n")
    await root.chmod(dir, 0o555)
    const result = await session.exec({ ...edit, cwd: dir })
    expectExit(result.exit, 4)
    expectBytes(result.stdout, "", "stdout")
    // The six random characters are different on every run, including on Linux.
    const message = textOf(result.stderr)
    assert(/couldn't open temporary file \.\/sed.{6}: Permission denied\n$/.test(message), message)
    expectBytes((await root.readFile(dir + "/note")).bytes, "old\n", "original")
    assert((await namesIn(root, dir)).join() === "note", "temporary file left")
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

export const sedAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(family, cases, recording, lock.upstream.archiveSha256),
  { family, name: "replace one hard link and keep the owner and group", run: editLink },
  { family, name: "refuse to follow a loop of links", run: followLoop },
  { family, name: "an edited file of root goes to the user who edits it", run: editFileOfRoot },
  { family, name: "refuse an edit in a read-only folder", run: readOnlyFolder },
  { family, name: "keep the original when the disk is full", run: fullDisk },
  { family, name: "keep the original when SIGINT ends an edit", run: interrupt },
  { family, name: "run e and s///e with /bin/sh", needs: [FAMILY.DASH], run: execute },
]
