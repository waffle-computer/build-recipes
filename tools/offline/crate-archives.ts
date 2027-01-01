import assert from "node:assert/strict"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { TarEntry } from "@waffle-os/runtime/tooling"
import { sha256Hex } from "../runtime-bootstrap.ts"
import { cargoHome } from "./build-paths.ts"

/** The parts of `cargo metadata` that say which crates a program is built from. */
export interface CrateMetadata {
  readonly packages: readonly {
    readonly name: string
    readonly version: string
    readonly source: string | null
  }[]
}

const LOCKED_CRATE =
  /^name = "(?<name>[^"]+)"\nversion = "(?<version>[^"]+)"\nsource = "[^"]+"\nchecksum = "(?<sha256>[0-9a-f]{64})"$/gm
/** The Rust SDK marks the crates that it changes. Its runtime archive has the changes. */
const SDK_REVISION = /\+waffle\.[0-9a-f]+$/

function lockedChecksums(lockfiles: readonly string[]): ReadonlyMap<string, string> {
  const locked = lockfiles.flatMap((file) =>
    Array.from(readFileSync(file, "utf8").matchAll(LOCKED_CRATE), ({ groups }) => groups!),
  )
  return new Map(locked.map(({ name, version, sha256 }) => [`${name}-${version}`, sha256!]))
}

function downloadedArchive(file: string): string {
  const cache = join(cargoHome(), "registry/cache")
  const path = readdirSync(cache)
    .map((registry) => join(cache, registry, file))
    .find(existsSync)
  assert.ok(path, `Cargo has not downloaded ${file}`)
  return path
}

/**
 * Keeps the published archive of every crate of the program in `directory`, as the GPL and the MPL ask for the sources
 * of what is linked. Each is the one that a lockfile names.
 */
export function keepCrateArchives(
  { packages }: CrateMetadata,
  lockfiles: readonly string[],
  directory: string,
): void {
  const checksums = lockedChecksums(lockfiles)
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  for (const { name, version, source } of packages) {
    // Our own source comes with the recipe.
    if (source === null && !SDK_REVISION.test(version)) continue
    const crate = `${name}-${version.replace(SDK_REVISION, "")}`
    const file = `${crate}.crate`
    const archive = downloadedArchive(file)
    assert.equal(sha256Hex(readFileSync(archive)), checksums.get(crate), `Checksum of ${file}`)
    cpSync(archive, join(directory, file))
  }
}

/** What a source archive gets from that folder. */
export function crateArchiveEntries(directory: string | undefined): TarEntry[] {
  if (directory === undefined) return []
  return readdirSync(directory).map((file) => ({
    path: `crates/${file}`,
    bytes: readFileSync(join(directory, file)),
    mode: 0o644,
  }))
}
