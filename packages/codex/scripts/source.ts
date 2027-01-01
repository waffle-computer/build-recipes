import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  extractPinnedSource,
  pinnedSourceIdentity,
  type PinnedArchive,
  type PinnedSource,
} from "../../../tools/pinned-source.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import lock from "../sources.lock.json" with { type: "json" }

export const root = resolve(import.meta.dirname, "..")
export const { upstream, mxc, openssl, crates } = lock
export const SOURCES = join(root, ".sources")

interface LockedPatch {
  readonly file: string
  readonly sha256: string
}
const pinned = (archive: PinnedArchive, patches: readonly LockedPatch[]): PinnedSource => ({
  archive,
  patches: patches.map(({ file, sha256 }) => ({ file: join(root, file), sha256 })),
})
/** Every archive that the recipe downloads itself. Cargo fetches the other crates by the checksums of the lockfile. */
export const sources = {
  codex: pinned(upstream.archive, upstream.patches),
  mxc: pinned(mxc.archive, [mxc.patch]),
  openssl: pinned(openssl.archive, []),
  crates: crates.map(({ archive, patch }) => pinned(archive, [patch])),
} as const

/** A tree that was patched before is used again, so a changed patch has to stop here. */
function checkPatches({ patches }: PinnedSource): void {
  for (const { file, sha256 } of patches)
    assert.equal(sha256Hex(readFileSync(file)), sha256, `${file} differs from its lock`)
}

async function extract(source: PinnedSource, file: string): Promise<string> {
  checkPatches(source)
  return extractPinnedSource(source, join(SOURCES, pinnedSourceIdentity(source)), (tree) =>
    assert.ok(existsSync(join(tree, file)), `${source.archive.label} has no ${file}`),
  )
}

const key = JSON.stringify
/** Cargo takes these directories in place of the releases with the same name and version. */
function patchTable(mxcTree: string, crateTrees: readonly string[]): string {
  const lines = crates.map(
    ({ name, version }, at) =>
      `${key(`${name}-${version}`)} = { package = ${key(name)}, path = ${key(crateTrees[at])} }`,
  )
  return ["[patch.crates-io]"]
    .concat(lines, [
      `[patch.${key(mxc.repository)}]`,
      `${mxc.name} = { path = ${key(join(mxcTree, mxc.directory))} }`,
      "",
    ])
    .join("\n")
}

/** The patched sources, and a Cargo configuration that names them. */
export async function prepareSources() {
  const codex = await extract(sources.codex, "codex-rs/Cargo.toml")
  const mxcTree = await extract(sources.mxc, join(mxc.directory, "Cargo.toml"))
  const crateTrees: string[] = []
  for (const source of sources.crates) crateTrees.push(await extract(source, "Cargo.toml"))
  const opensslTree = await extract(sources.openssl, "openssl/Configure")
  const table = patchTable(mxcTree, crateTrees)
  const config = join(SOURCES, "patches.toml")
  mkdirSync(SOURCES, { recursive: true })
  if (!existsSync(config) || readFileSync(config, "utf8") !== table) writeFileSync(config, table)
  return {
    workspace: join(codex, "codex-rs"),
    /** Cargo configuration file. */
    config,
    openssl: {
      tree: join(opensslTree, "openssl"),
      identity: pinnedSourceIdentity(sources.openssl),
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  console.log(JSON.stringify(await prepareSources()))
