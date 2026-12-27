import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { familyUpstream, verifyCompiledNotices } from "../../../tools/notices/compiled-sources.ts"
import { extractPinnedSource, pinnedSourceIdentity } from "../../../tools/pinned-source.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import lock from "../sources.lock.json" with { type: "json" }

export const root = resolve(import.meta.dirname, "..")
export const compiled = familyUpstream(FAMILY.FASTFETCH)
export const upstream = {
  ...lock.upstream,
  patches: lock.upstream.patches.map((patch) => ({ ...patch, file: join(root, patch.file) })),
}

function license(file: string, hash: string) {
  const bytes = readFileSync(join(root, "licenses", file))
  assert.equal(sha256Hex(bytes), hash, `Changed license: ${file}`)
  return bytes.toString("utf8")
}

export function prepareSource() {
  const directory = join(root, ".sources", pinnedSourceIdentity(upstream))
  return extractPinnedSource(upstream, directory, (source) => {
    assert.equal(
      readFileSync(join(source, "LICENSE"), "utf8"),
      license("fastfetch.txt", upstream.licenseSha256),
    )
    const header = readFileSync(join(source, "src/3rdparty/yyjson/yyjson.h"), "utf8")
    assert.ok(header.startsWith(license("yyjson.txt", upstream.bundled.yyjson.licenseSha256)))
    verifyCompiledNotices(compiled, { pin: upstream.archive.sha256, root: source })
  })
}
