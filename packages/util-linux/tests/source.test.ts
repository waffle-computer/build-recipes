import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { pinnedUpstreamArchivesForFamily } from "../../../tools/offline/upstream-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { root, upstream } from "../scripts/source.ts"

test("the recipe builds the unpatched release archive alone", () => {
  assert.deepEqual(pinnedUpstreamArchivesForFamily(FAMILY.UTIL_LINUX, join(root, "../..")), [
    upstream.archive,
  ])
  assert.deepEqual(upstream.patches, [])
  const series = upstream.version.split(".").slice(0, 2).join(".")
  assert.equal(
    upstream.archive.url,
    `https://www.kernel.org/pub/linux/utils/util-linux/v${series}/util-linux-${upstream.version}.tar.xz`,
  )
})
