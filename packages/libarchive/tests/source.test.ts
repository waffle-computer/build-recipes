import assert from "node:assert/strict"
import { resolve } from "node:path"
import { test } from "node:test"
import { pinnedUpstreamArchivesForFamily } from "../../../tools/offline/upstream-archives.ts"
import { readStaticLibraryLock } from "../../../tools/static-libraries.ts"
import { family, root, upstream } from "../scripts/source.ts"

test("offline sources include libarchive and all four static codecs", () => {
  const repo = resolve(root, "../..")
  const { bzip2, liblzma, zlib, zstd } = readStaticLibraryLock(repo)
  const archives = pinnedUpstreamArchivesForFamily(family, repo)
  assert.deepEqual(
    archives.map((pin) => pin.sha256),
    [upstream, bzip2, liblzma, zlib, zstd].map((pin) => pin.archiveSha256),
  )
})
