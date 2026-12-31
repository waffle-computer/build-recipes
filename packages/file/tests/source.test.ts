import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { pinnedUpstreamArchivesForFamily } from "../../../tools/offline/upstream-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { readStaticLibraryLock, STATIC_LIBRARY } from "../../../tools/static-libraries.ts"
import { root, upstream } from "../scripts/source.ts"

test("the offline recipe fetches the release archive and those of the linked libraries", () => {
  const repoRoot = join(root, "../..")
  const libraries = readStaticLibraryLock(repoRoot)
  const archives = pinnedUpstreamArchivesForFamily(FAMILY.FILE, repoRoot)
  const hashes = archives.map(({ sha256 }) => sha256)
  const expected = [
    upstream.archiveSha256,
    libraries[STATIC_LIBRARY.ZLIB].archiveSha256,
    libraries[STATIC_LIBRARY.BZIP2].archiveSha256,
  ]
  assert.deepEqual(hashes.toSorted(), expected.toSorted())
  const { version, archive } = upstream
  assert.equal(archive, `https://astron.com/pub/file/file-${version}.tar.gz`)
})
