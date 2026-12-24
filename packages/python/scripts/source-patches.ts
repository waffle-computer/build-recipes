import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const packageRoot = resolve(import.meta.dirname, "..")
const PROVENANCE = "third-party/cpython/provenance.json"

/** The lists in `provenance.json`: one build's patches to the pinned CPython source each. */
export const PATCH_LIST = {
  INTERPRETER: "appliedPatches",
  THREADED_HOST: "threadedHostPatches",
} as const

export type PatchList = (typeof PATCH_LIST)[keyof typeof PATCH_LIST]

export interface SourcePatch {
  readonly path: string
  readonly sha256: string
}

/** The patches of one build, once each file matches its recorded digest. */
export function sourcePatches(list: PatchList, root = packageRoot): readonly SourcePatch[] {
  const provenance: unknown = JSON.parse(readFileSync(resolve(root, PROVENANCE), "utf8"))
  assert.ok(provenance && typeof provenance === "object", "Invalid CPython provenance")
  const records: unknown = Object.entries(provenance).find(([name]) => name === list)?.[1]
  assert.ok(Array.isArray(records) && records.length > 0, `${list} lists patches`)
  return records.map((record: unknown) => {
    assert.ok(record && typeof record === "object" && "path" in record && "sha256" in record)
    const { path, sha256: digest } = record
    assert.ok(typeof path === "string" && typeof digest === "string", "Invalid patch record")
    const actual = createHash("sha256")
      .update(readFileSync(resolve(root, path)))
      .digest("hex")
    assert.equal(actual, digest, `Patch digest: ${path}`)
    return { path, sha256: digest }
  })
}

/** Patches a build's own copy of the source. The verified copy that every build starts from stays pristine. */
export function applySourcePatches(source: string, patches: readonly SourcePatch[]): void {
  for (const patch of patches) {
    const file = resolve(packageRoot, patch.path)
    const args = ["-p1", "-s", "--no-backup-if-mismatch", "-i", file]
    execFileSync("patch", args, { cwd: source, stdio: "inherit" })
  }
}
