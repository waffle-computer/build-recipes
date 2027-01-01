import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { pinnedUpstreamArchivesForFamily } from "../../../tools/offline/upstream-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { root, upstream } from "../scripts/source.ts"

test("the offline recipe needs only the release archive, which brings zlib", () => {
  const archives = pinnedUpstreamArchivesForFamily(FAMILY.BINUTILS, join(root, "../.."))
  assert.deepEqual(archives, [
    {
      label: FAMILY.BINUTILS,
      url: `https://ftp.gnu.org/gnu/binutils/binutils-${upstream.version}.tar.xz`,
      sha256: upstream.archiveSha256,
      bytes: upstream.archiveBytes,
    },
  ])
})
