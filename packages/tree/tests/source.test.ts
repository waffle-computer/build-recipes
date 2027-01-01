import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { pinnedUpstreamArchivesForFamily } from "../../../tools/offline/upstream-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { readLicense, root, upstream } from "../scripts/source.ts"
import recording from "./linux-recording.json" with { type: "json" }

test("the offline recipe fetches just the archive of the pinned commit", () => {
  assert.deepEqual(pinnedUpstreamArchivesForFamily(FAMILY.TREE, join(root, "..", "..")), [
    upstream.archive,
  ])
  assert.equal(
    upstream.archive.url,
    `https://codeload.github.com/Old-Man-Programmer/tree/tar.gz/${upstream.commit}`,
  )
})

test("upstream compiles without a patch, and the Linux recording is of the same archive", () => {
  assert.deepEqual(upstream.patches, [])
  assert.equal(recording.source, upstream.archive.sha256)
})

test("both license texts are the pinned ones", () => {
  assert.match(readLicense("LICENSE.tree", upstream.licenseSha256), /GNU GENERAL PUBLIC LICENSE/)
  assert.match(
    readLicense("LICENSE.LGPL-2.1.txt", upstream.lgplSha256),
    /GNU LESSER GENERAL PUBLIC LICENSE/,
  )
})
