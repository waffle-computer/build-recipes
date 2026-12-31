import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { pinnedUpstreamArchivesForFamily } from "../../../tools/offline/upstream-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { archives, root, upstream } from "../scripts/source.ts"
import recording from "./linux-recording.json" with { type: "json" }

test("the offline build includes grep and PCRE2", () => {
  assert.deepEqual(pinnedUpstreamArchivesForFamily(FAMILY.GREP_GNU, join(root, "../..")), archives)
  assert.equal(recording.source, upstream.grep.archiveSha256)
})
