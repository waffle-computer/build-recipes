import { basename, join, resolve } from "node:path"
import { familyUpstream, verifyCompiledNotices } from "../../../tools/notices/compiled-sources.ts"
import { pinnedArchive } from "../../../tools/offline/upstream-archives.ts"
import { extractPinnedSource } from "../../../tools/pinned-source.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import lock from "../sources.lock.json" with { type: "json" }

export const root = resolve(import.meta.dirname, "..")
export const compiled = familyUpstream(FAMILY.GREP_GNU)
export const { upstream } = lock
// The trace covers the program and the static library in a single source tree.
export const archives = Object.entries(upstream).map(([name, item]) =>
  pinnedArchive(`${FAMILY.GREP_GNU}/${name}`, item),
)

export const pin = sha256Hex(
  new TextEncoder().encode(archives.map(({ sha256 }) => sha256).join(":")),
)

export async function prepareSource() {
  const directory = join(root, ".sources", pin)
  for (const archive of archives) {
    const name = basename(archive.label)
    await extractPinnedSource({ archive, patches: [] }, join(directory, name), () => {})
  }
  verifyCompiledNotices(compiled, { pin, root: directory })
  return directory
}
