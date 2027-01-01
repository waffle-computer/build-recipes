import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { pinnedUpstreamArchivesForFamily } from "../../../tools/offline/upstream-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { archive, root, upstream } from "../scripts/source.ts"
import recording from "./linux-recording.json" with { type: "json" }
import outputSyncRecording from "./output-sync-recording.json" with { type: "json" }
import shellRecording from "./shell-recording.json" with { type: "json" }

test("the offline recipe fetches the one release archive, which the recording is from too", () => {
  assert.deepEqual(pinnedUpstreamArchivesForFamily(FAMILY.MAKE, join(root, "../..")), [archive])
  assert.equal(archive.url, `https://ftp.gnu.org/gnu/make/make-${upstream.version}.tar.gz`)
  assert.equal(recording.source, archive.sha256)
  assert.equal(shellRecording.source, archive.sha256)
  assert.equal(outputSyncRecording.source, archive.sha256)
})
