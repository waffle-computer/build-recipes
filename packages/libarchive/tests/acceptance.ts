import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectBytes,
  expectExecution,
  expectExit,
  required,
  stdinCommandRequest,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import archives from "./archives.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

// Linux and Waffle spell strerror(-1) differently. Check the path diagnostic and all writes.
async function parentPath(session: FamilyAcceptanceSession) {
  const root = "/tmp/tar-boundary"
  await session.filesystem.mkdirp(root + "/out")
  await session.filesystem.writeFile(root + "/outside", "untouched")
  const result = await session.exec(
    stdinCommandRequest(
      ["bsdtar", "-xf", "-", "-C", "out"],
      Uint8Array.fromBase64(archives.paths),
      root,
    ),
  )
  expectExit(result.exit, 1)
  const error = new TextDecoder().decode(result.stderr)
  assert(error.includes("../outside: Path contains '..'"), error)
  assert(error.includes("Removing leading '/'"), error)
  for (const [path, text] of [
    ["outside", "untouched"],
    ["out/absolute", "here"],
    ["out/inside", "yes"],
  ] as const) {
    expectBytes(required(await session.filesystem.readFile(root + "/" + path), path), text, path)
  }
}

// PAX stores holes only when the filesystem can report their extents. Require the same logical bytes.
async function sparse(session: FamilyAcceptanceSession) {
  const root = "/tmp/tar-sparse"
  await session.filesystem.mkdirp(root)
  const data = new Uint8Array(1048576 + 3)
  data.set(new TextEncoder().encode("start"))
  data.set(new TextEncoder().encode("end"), 1048576)
  expectExecution(
    await session.exec(
      stdinCommandRequest(["bsdtar", "-xSf", "-"], Uint8Array.fromBase64(archives.sparse), root),
    ),
    0,
    "",
  )
  expectExecution(
    await session.exec(commandRequest(["bsdtar", "-cf", "pax.tar", "holes"], root)),
    0,
    "",
  )
  expectExecution(
    await session.exec(commandRequest(["bsdtar", "-xOf", "pax.tar", "holes"], root)),
    0,
    data,
  )
}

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

const family = FAMILY.LIBARCHIVE
export const libarchiveCases = [
  linuxAcceptance(family, cases, recording, lock.upstream.libarchive.archiveSha256),
  { name: "parent path refused without changing its target", family, run: parentPath },
  { name: "unzip wildcard selection in the default locale", family, run: zipPatterns },
  { name: "sparse data survives a PAX round trip", family, run: sparse },
]
