import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { familyUpstream, verifyCompiledNotices } from "../../../tools/notices/compiled-sources.ts"
import { extractPinnedSource, pinnedSourceIdentity } from "../../../tools/pinned-source.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import lock from "../sources.lock.json" with { type: "json" }

export const packageRoot = resolve(import.meta.dirname, "..")
export const { upstream } = lock
export const compiled = familyUpstream(FAMILY.BTOP)

export function checkedText(file: string, sha256: string) {
  const bytes = readFileSync(join(packageRoot, "licenses", file))
  assert.equal(sha256Hex(bytes), sha256, `Changed license: ${file}`)
  return bytes.toString("utf8")
}

export function verifyCxxNotices(sysroot: string, target: string) {
  for (const [name, hash] of Object.entries(lock.cxxNotices)) {
    const file = name + "-LICENSE.TXT"
    const path = join(sysroot, "share", target, "LICENSES", file)
    assert.equal(sha256Hex(readFileSync(path)), hash, `Changed sysroot license: ${file}`)
  }
}

export async function prepareSource() {
  const dir = join(packageRoot, ".sources", "btop-" + pinnedSourceIdentity(upstream))
  return extractPinnedSource(upstream, dir, (root) => {
    const { fmt, widecharwidth } = upstream.bundled
    assert.equal(
      readFileSync(join(root, "LICENSE"), "utf8"),
      checkedText("btop.txt", upstream.licenseSha256),
    )
    assert.equal(
      readFileSync(join(root, fmt.notice), "utf8"),
      checkedText("fmt.txt", fmt.licenseSha256),
    )
    assert.equal(sha256Hex(readFileSync(join(root, widecharwidth.header))), widecharwidth.sha256)
    verifyCompiledNotices(compiled, { pin: upstream.archive.sha256, root })
  })
}
