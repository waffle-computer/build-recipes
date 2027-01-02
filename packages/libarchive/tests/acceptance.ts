import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectExecution,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import archives from "./archives.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

// In the default locale, musl fnmatch skips an invalid byte for * but cannot consume it as one character for ?.
// Linux glibc returns both "raw" and "letter" for x?.txt. The Linux replay also checks the byte locale.
async function zipPatterns(session: FamilyAcceptanceSession) {
  const root = "/tmp/zip-patterns"
  await session.filesystem.mkdirp(root)
  await session.filesystem.writeFile(
    root + "/members.zip",
    Uint8Array.fromBase64(archives.patternZip),
  )
  const match = (pattern: string) =>
    session.exec(commandRequest(["unzip", "-p", "members.zip", pattern], root))
  expectExecution(await match("*.txt"), 0, "raw\nletter\nplain\n")
  expectExecution(await match("x?.txt"), 0, "letter\n")
}

// The member name uses NEC codes 8740 and 878A and IBM code FBFC, outside standard Shift JIS.
async function cp932Extensions(session: FamilyAcceptanceSession) {
  const root = "/tmp/zip-cp932"
  await session.filesystem.mkdirp(root)
  await session.filesystem.writeFile(
    root + "/names.zip",
    Uint8Array.fromBase64(archives.cp932Extensions),
  )
  const request = commandRequest(["unzip", "-q", "-I", "CP932", "names.zip"], root)
  expectExecution(await session.exec(request), 0, "")
  const contents = await session.filesystem.readText(root + "/①㈱髙.txt")
  assert(contents === "contents\n", "Missing or incorrect CP932 member")
}

// glibc has an lchmod that refuses every link, so on Linux unzip also prints "Cannot set mode for 'out/symlink'". The C
// library here has none, so upstream skips the call. Both leave the same link.
async function symbolicLink(session: FamilyAcceptanceSession) {
  const root = "/tmp/zip-link"
  await session.filesystem.mkdirp(root)
  await session.filesystem.writeFile(root + "/link.zip", Uint8Array.fromBase64(archives.symlink))
  expectExecution(
    await session.exec(commandRequest(["unzip", "link.zip", "-d", "out"], root)),
    0,
    "Archive:  link.zip\n extracting: out/file\n extracting: out/symlink -> file\n",
  )
  const files = await session.filesystem.root("/")
  try {
    const target = new TextDecoder().decode(await files.readlink(root + "/out/symlink"))
    assert(target === "file", target)
  } finally {
    await files.close()
  }
}

const family = FAMILY.LIBARCHIVE
export const libarchiveCases = [
  linuxAcceptance(family, cases, recording, lock.upstream.libarchive.archiveSha256),
  { name: "unzip extracts NEC and IBM characters in CP932 names", family, run: cp932Extensions },
  { name: "unzip wildcard selection in the default locale", family, run: zipPatterns },
  { name: "unzip extracts a symbolic link as a link", family, run: symbolicLink },
]
