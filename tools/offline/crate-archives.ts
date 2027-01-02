import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import type { TarEntry } from "@waffle-os/runtime/tooling"
import { sha256Hex } from "../runtime-bootstrap.ts"
import { cargoHome } from "./build-paths.ts"

/** The folder of a source archive that has the crates. Cargo calls its layout a local registry. */
const REGISTRY = "crates"

/** The parts of `cargo metadata` that say which crates a program is built from. */
export interface CrateMetadata {
  readonly packages: readonly {
    readonly id: string
    readonly name: string
    readonly version: string
    readonly manifest_path: string
  }[]
  readonly workspace_members: readonly string[]
}

interface Dependency {
  readonly version: string
  /** The name on crates.io, where the crate uses another one. */
  readonly package?: string
  readonly features?: readonly string[]
  readonly optional?: boolean
  readonly "default-features"?: boolean
  /** The same in older crates. */
  readonly default_features?: boolean
}

interface Dependencies {
  readonly dependencies?: Readonly<Record<string, string | Dependency>>
  readonly "build-dependencies"?: Readonly<Record<string, string | Dependency>>
  /** Nobody builds them, but Cargo refuses a crate whose features name one that its index entry leaves out. */
  readonly "dev-dependencies"?: Readonly<Record<string, string | Dependency>>
}

/** The parts of a published `Cargo.toml` that a registry's index repeats. */
interface Manifest extends Dependencies {
  readonly package: { readonly links?: string }
  readonly features?: Readonly<Record<string, readonly string[]>>
  readonly target?: Readonly<Record<string, Dependencies>>
}

interface LockedCrate {
  readonly name: string
  readonly version: string
  readonly sha256: string
}

const LOCKED_CRATE =
  /^name = "(?<name>[^"]+)"\nversion = "(?<version>[^"]+)"\nsource = "[^"]+"\nchecksum = "(?<sha256>[0-9a-f]{64})"$/gm
/** The Rust SDK marks the crates that it changes. Its runtime archive has the changes. */
const SDK_REVISION = /\+waffle\.[0-9a-f]+$/

function lockedCrates(lockfiles: readonly string[]): ReadonlyMap<string, LockedCrate> {
  const crates = new Map<string, LockedCrate>()
  for (const file of lockfiles) {
    for (const { groups } of readFileSync(file, "utf8").matchAll(LOCKED_CRATE)) {
      const { name, version, sha256 } = groups as unknown as LockedCrate
      const identity = `${name}-${version}`
      const known = crates.get(identity)?.sha256 ?? sha256
      assert.equal(sha256, known, `The lockfiles disagree about ${identity}`)
      crates.set(identity, { name, version, sha256 })
    }
  }
  return crates
}

function downloadedArchive(file: string): string {
  const cache = join(cargoHome(), "registry/cache")
  const path = readdirSync(cache)
    .map((registry) => join(cache, registry, file))
    .find(existsSync)
  assert.ok(path, `Cargo has not downloaded ${file}`)
  return path
}

function indexedDependencies(
  entries: Dependencies["dependencies"] = {},
  kind: string,
  target: string | null,
) {
  return Object.entries(entries).map(([name, entry]) => {
    const dependency: Dependency = typeof entry === "string" ? { version: entry } : entry
    return {
      name,
      package: dependency.package,
      req: dependency.version,
      features: dependency.features ?? [],
      optional: dependency.optional ?? false,
      default_features: dependency["default-features"] ?? dependency.default_features ?? true,
      target,
      kind,
    }
  })
}

const dependenciesFor = (entries: Dependencies, target: string | null) =>
  indexedDependencies(entries.dependencies, "normal", target).concat(
    indexedDependencies(entries["build-dependencies"], "build", target),
    indexedDependencies(entries["dev-dependencies"], "dev", target),
  )

/** What a registry's index says about a crate: https://doc.rust-lang.org/cargo/reference/registry-index.html */
export function indexEntry({ name, version, sha256 }: LockedCrate, archive: string) {
  const args = ["-xzOf", archive, `${name}-${version}/Cargo.toml`]
  const manifest = Bun.TOML.parse(execFileSync("tar", args, { encoding: "utf8" })) as Manifest
  const targets = Object.entries(manifest.target ?? {})
  return {
    name,
    vers: version,
    deps: dependenciesFor(manifest, null).concat(
      targets.flatMap(([target, entries]) => dependenciesFor(entries, target)),
    ),
    cksum: sha256,
    features: {},
    // Only here Cargo accepts the newer forms, such as `dep:name`.
    features2: manifest.features ?? {},
    yanked: false,
    links: manifest.package.links,
    v: 2,
  }
}

/** Where a registry's index has a crate. */
function indexFile(crate: string): string {
  const name = crate.toLowerCase()
  if (name.length < 3) return `index/${name.length}/${name}`
  if (name.length === 3) return `index/3/${name[0]}/${name}`
  return `index/${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`
}

/**
 * Makes `directory` a registry with the published archive of every crate that a lockfile names. The GPL and the MPL ask
 * for the sources of what is linked, and Cargo can build the program from them without a network.
 */
export function keepCrateArchives(lockfiles: readonly string[], directory: string): void {
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  for (const [identity, crate] of lockedCrates(lockfiles)) {
    const file = `${identity}.crate`
    const archive = downloadedArchive(file)
    assert.equal(sha256Hex(readFileSync(archive)), crate.sha256, `Checksum of ${file}`)
    cpSync(archive, join(directory, file))
    const index = join(directory, indexFile(crate.name))
    mkdirSync(dirname(index), { recursive: true })
    appendFileSync(index, `${JSON.stringify(indexEntry(crate, archive))}\n`)
  }
}

/** Fails when a crate that the program is built from isn't there, such as a version that only the Rust SDK names. */
export function assertCratesKept(metadata: CrateMetadata, directory: string): void {
  const own = new Set(metadata.workspace_members)
  const missing = metadata.packages
    .filter(({ id }) => !own.has(id))
    .map(({ name, version }) => `${name}-${version.replace(SDK_REVISION, "")}.crate`)
    .filter((file) => !existsSync(join(directory, file)))
  assert.deepEqual(missing, [], "Crates of the program without their published archive")
}

/** What a source archive gets from that folder. */
export function crateArchiveEntries(directory: string | undefined): TarEntry[] {
  if (directory === undefined) return []
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((file) => ({
      path: `${REGISTRY}${file.slice(directory.length)}`,
      bytes: readFileSync(file),
      mode: 0o644,
    }))
}

/** An empty Cargo home that knows no crates but those of the source archive unpacked in `source`. */
export function archivedCargoHome(source: string, home: string): string {
  const registry = join(source, REGISTRY)
  mkdirSync(home)
  const config = [
    '[source.crates-io]\nreplace-with = "archive"',
    `[source.archive]\nlocal-registry = ${JSON.stringify(registry)}\n`,
  ]
  writeFileSync(join(home, "config.toml"), config.join("\n"))
  return home
}
