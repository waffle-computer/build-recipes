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
export const compiled = familyUpstream(FAMILY.FILE)
export const upstream = lock.upstream.file
export const { database } = lock

const source = { archive: pinnedArchive(`${FAMILY.FILE}/file`, upstream), patches: [] }

function licenseText(): string {
  const bytes = readFileSync(join(root, upstream.licensePath))
  assert.equal(sha256Hex(bytes), upstream.licenseSha256, `Changed license: ${upstream.licensePath}`)
  return bytes.toString("utf8")
}

export function prepareSource() {
  const directory = join(root, ".sources", pinnedSourceIdentity(source))
  return extractPinnedSource(source, directory, (tree) => {
    assert.equal(readFileSync(join(tree, "COPYING"), "utf8"), licenseText())
    verifyCompiledNotices(compiled, { pin: upstream.archiveSha256, root: tree })
  })
}
