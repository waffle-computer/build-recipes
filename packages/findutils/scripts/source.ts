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
export const compiled = familyUpstream(FAMILY.FINDUTILS)
export const { upstream } = lock
export const archive = pinnedArchive(FAMILY.FINDUTILS, upstream)

export function prepareSource() {
  const source = { archive, patches: [] }
  const directory = join(root, ".sources", pinnedSourceIdentity(source))
  return extractPinnedSource(source, directory, (tree) => {
    const license = readFileSync(join(root, "licenses/LICENSE.GPL-3.0.txt"))
    assert.equal(sha256Hex(license), upstream.licenseSha256, "Changed license")
    assert.ok(license.equals(readFileSync(join(tree, "COPYING"))), "COPYING differs")
    verifyCompiledNotices(compiled, { pin: archive.sha256, root: tree })
  })
}
