import assert from "node:assert/strict"
import { copyFileSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { extractPinnedSource, pinnedSourceIdentity } from "../../../tools/pinned-source.ts"
import lock from "../sources.lock.json" with { type: "json" }

export const root = resolve(import.meta.dirname, "..")
export const { upstream } = lock
const LICENSES = { "LICENSE-MIT": "MIT.txt", UNLICENSE: "UNLICENSE.txt" } as const
const LOCKFILE = "Cargo.lock"
/** The crates that the program is built from. The notices are written from it, and the license check reads it again. */
export const metadataFile = join(root, ".build/cargo-metadata.json")
/** The archives of all those crates. The program is under the GPL as a whole, so its sources include them. */
export const crateArchives = join(root, ".build/crates")
export const lockfile = join(root, LOCKFILE)

/**
 * The release on crates.io. It has the sources and lockfile of the tag, without 60 MB of documentation. Our lockfile
 * replaces its own and names the Rust SDK's versions of a few crates.
 */
export function prepareSource() {
  const directory = join(root, ".sources", pinnedSourceIdentity(upstream))
  return extractPinnedSource(upstream, directory, (source) => {
    const read = (file: string) => readFileSync(join(source, file), "utf8")
    assert.equal(JSON.parse(read(".cargo_vcs_info.json")).git.sha1, upstream.commit)
    for (const [file, copy] of Object.entries(LICENSES))
      assert.equal(read(file), readFileSync(join(root, "licenses", copy), "utf8"), file)
    copyFileSync(lockfile, join(source, LOCKFILE))
  })
}
