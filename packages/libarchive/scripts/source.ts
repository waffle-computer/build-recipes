import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { familyUpstream, verifyCompiledNotices } from "../../../tools/notices/compiled-sources.ts"
import { pinnedArchive } from "../../../tools/offline/upstream-archives.ts"
import { extractPinnedSource, pinnedSourceIdentity } from "../../../tools/pinned-source.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import lock from "../sources.lock.json" with { type: "json" }

export const root = resolve(import.meta.dirname, "..")
export const family = FAMILY.LIBARCHIVE
export const compiled = familyUpstream(family)
export const upstream = lock.upstream.libarchive
const source = { archive: pinnedArchive(`${family}/libarchive`, upstream), patches: [] }

export function prepareSource() {
  assert.equal(sha256Hex(readFileSync(join(root, upstream.licensePath))), upstream.licenseSha256)
  const directory = join(root, ".sources", pinnedSourceIdentity(source))
  return extractPinnedSource(source, directory, (tree) =>
    verifyCompiledNotices(compiled, { pin: source.archive.sha256, root: tree }),
  )
}
