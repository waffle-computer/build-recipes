import assert from "node:assert/strict"
import { test } from "node:test"
import { verifyCredits } from "../../static-libs/scripts/credits.ts"
import { pinnedUpstreamArchivesForFamily } from "../../../tools/offline/upstream-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { sharedDefinitions, wasiDefinitions } from "../scripts/options.ts"
import { prepareSource, recipeRoot, sourceFiles, upstream } from "../scripts/source.ts"

test("the offline recipe fetches just the release archive of the pinned version", () => {
  const archives = pinnedUpstreamArchivesForFamily(FAMILY.SQLITE3, recipeRoot)
  assert.deepEqual(
    archives.map(({ url }) => url),
    [upstream.archive],
  )
  const [major, minor, patch] = upstream.version.split(".").map(Number)
  const digits = `${major}${String(minor).padStart(2, "0")}${String(patch).padStart(2, "0")}00`
  assert.match(upstream.archive, new RegExp(`/sqlite-autoconf-${digits}\\.tar\\.gz$`))
})

test("the lock accounts for the code that SQLite took from others", async () => {
  verifyCredits(upstream.name, upstream.credits, {
    root: await prepareSource(),
    files: sourceFiles,
  })
})

test("the build on Linux differs only in the file locks it has to choose on Waffle", () => {
  assert.deepEqual(
    wasiDefinitions.filter((definition) => !sharedDefinitions.includes(definition)),
    ['-DSQLITE_DEFAULT_UNIX_VFS="unix"'],
  )
})
