import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { familyUpstream, verifyCompiledNotices } from "../../../tools/notices/compiled-sources.ts"
import { pinnedUpstreamArchivesForFamily } from "../../../tools/offline/upstream-archives.ts"
import { extractPinnedSource, pinnedSourceIdentity } from "../../../tools/pinned-source.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import { verifyCredits } from "../../static-libs/scripts/credits.ts"
import lock from "../sources.lock.json" with { type: "json" }

export const root = resolve(import.meta.dirname, "..")
export const recipeRoot = resolve(root, "../..")
export const { upstream } = lock
export const compiled = familyUpstream(FAMILY.SQLITE3)
export const sourceFiles = ["shell.c", "sqlite3.c"]

function license(file: string, hash: string) {
  const bytes = readFileSync(join(root, "licenses", file))
  assert.equal(sha256Hex(bytes), hash, `Changed license: ${file}`)
  return bytes.toString("utf8")
}

function verifySource(source: string) {
  assert.equal(
    readFileSync(join(source, upstream.licensePath), "utf8"),
    license("sqlite.txt", upstream.licenseSha256),
  )
  license("fpfmt.txt", upstream.bundled.fpfmt.licenseSha256)
  verifyCredits(upstream.name, upstream.credits, { root: source, files: sourceFiles })
  verifyCompiledNotices(compiled, { pin: upstream.archiveSha256, root: source })
}

export function prepareSource() {
  const [archive] = pinnedUpstreamArchivesForFamily(FAMILY.SQLITE3, recipeRoot)
  assert(archive)
  const source = { archive, patches: [] }
  const directory = join(root, ".sources", pinnedSourceIdentity(source))
  return extractPinnedSource(source, directory, verifySource)
}
