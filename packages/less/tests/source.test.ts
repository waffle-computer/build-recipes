import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import {
  pinnedArchive,
  pinnedUpstreamArchivesForFamily,
} from "../../../tools/offline/upstream-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { clearSourceLock } from "../../coreutils/scripts/build-clear.ts"
import { archive, prepareSource, root, upstream } from "../scripts/source.ts"
import recording from "./linux-recording.json" with { type: "json" }

test("the offline recipe carries less and the same terminfo as clear", () => {
  assert.deepEqual(pinnedUpstreamArchivesForFamily(FAMILY.LESS, join(root, "../..")), [
    archive,
    pinnedArchive("coreutils/ncurses", clearSourceLock.upstream),
  ])
})

test("the Linux recording and notices use the pinned, unmodified source", async () => {
  assert.deepEqual(upstream.patches, [])
  assert.equal(recording.source, archive.sha256)
  await prepareSource()
})
