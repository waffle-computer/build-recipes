import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { familyUpstream, verifyCompiledNotices } from "../../../tools/notices/compiled-sources.ts"
import { extractPinnedSource, pinnedSourceIdentity } from "../../../tools/pinned-source.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }

export const root = resolve(import.meta.dirname, "..")
export const compiled = familyUpstream(FAMILY.UTIL_LINUX)
export const { upstream } = lock

/** The license texts of both programs: the programs' own, the default one and libsmartcols'. */
export function readLicenses(): readonly { readonly name: string; readonly text: string }[] {
  return upstream.spdx
    .split(" AND ")
    .map((name) => ({ name, text: readFileSync(join(root, "licenses", `${name}.txt`), "utf8") }))
}

export function prepareSource() {
  const directory = join(root, ".sources", pinnedSourceIdentity(upstream))
  return extractPinnedSource(upstream, directory, (source) => {
    for (const { name, text } of readLicenses()) {
      const original = join(source, "Documentation/licenses", `COPYING.${name}`)
      assert.equal(text, readFileSync(original, "utf8"), `Changed license: ${name}`)
    }
    verifyCompiledNotices(compiled, { pin: upstream.archive.sha256, root: source })
  })
}
