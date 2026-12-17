import assert from "node:assert/strict"
import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { staticLibraryCacheKeys } from "../../../tools/staged-cache/static-library-key.ts"
import {
  isStaticLibrary,
  isStaticLibraryGroup,
  readStaticLibraryLock,
  STATIC_LIBRARY,
  STATIC_LIBRARY_GROUPS,
  type StaticLibrary,
  type StaticLibraryTarget,
} from "../../../tools/static-libraries.ts"
import { repoRoot } from "./paths.ts"
import { prepareSource } from "./sources.ts"
import { defaultStoreRoot, ensureStaticLibraries } from "./static-libs.ts"
import { sha256Hex, storeEntryPath } from "./store.ts"

const COMMAND = {
  BUILD: "build",
  PREPARE: "prepare",
  CACHE_KEY: "cache-key",
  PRUNE: "prune",
} as const

type Command = (typeof COMMAND)[keyof typeof COMMAND]

const USAGE =
  "Usage: bun packages/static-libs/scripts/cli.ts <build|prepare|cache-key|prune> [--group <name>] [library...]"

function parseSelection(argv: readonly string[]): readonly StaticLibrary[] {
  if (argv.length === 0) return Object.values(STATIC_LIBRARY)
  if (argv[0] === "--group") {
    const group = argv[1]
    assert.ok(group && isStaticLibraryGroup(group) && argv.length === 2, USAGE)
    return STATIC_LIBRARY_GROUPS[group]
  }
  for (const name of argv) assert.ok(isStaticLibrary(name), `Unknown static library: ${name}`)
  return argv as readonly StaticLibrary[]
}

/** Every (target, library) build the selection needs, keyed by its exact store entry. */
function plannedEntries(selection: readonly StaticLibrary[]): Map<string, string> {
  const lock = readStaticLibraryLock(repoRoot)
  const storeRoot = defaultStoreRoot()
  const entries = new Map<string, string>()
  const targets = new Set(selection.flatMap((library) => lock[library].targets))
  for (const target of targets) {
    const roots = selection.filter((library) => lock[library].targets.includes(target))
    const keys = staticLibraryCacheKeys(roots, target, { root: repoRoot, storeRoot, lock })
    for (const [library, key] of keys) {
      entries.set(storeEntryPath(storeRoot, target, library, key), `${target}/${library}/${key}`)
    }
  }
  return entries
}

function prune(selection: readonly StaticLibrary[]): readonly string[] {
  const keep = new Set(plannedEntries(selection).keys())
  const storeRoot = defaultStoreRoot()
  const removed: string[] = []
  if (!existsSync(storeRoot)) return removed
  for (const target of readdirSync(storeRoot)) {
    for (const name of readdirSync(join(storeRoot, target))) {
      const entry = join(storeRoot, target, name)
      if (keep.has(entry)) continue
      rmSync(entry, { recursive: true, force: true })
      removed.push(entry)
    }
  }
  return removed
}

async function build(selection: readonly StaticLibrary[]): Promise<unknown[]> {
  const lock = readStaticLibraryLock(repoRoot)
  const built: unknown[] = []
  for (const library of selection) {
    for (const target of lock[library].targets) {
      const installed = await ensureStaticLibraries([library], target as StaticLibraryTarget)
      built.push({ library, target, entry: installed.get(library)?.entry })
    }
  }
  return built
}

async function main(argv: readonly string[]): Promise<void> {
  const command = argv[0] as Command | undefined
  assert.ok(command && (Object.values(COMMAND) as readonly string[]).includes(command), USAGE)
  const selection = parseSelection(argv.slice(1))
  if (command === COMMAND.CACHE_KEY) {
    const lines = Array.from(plannedEntries(selection).values()).toSorted()
    console.log(sha256Hex(lines.join("\n")))
    return
  }
  if (command === COMMAND.PRUNE) {
    console.log(JSON.stringify({ removed: prune(selection) }, null, 2))
    return
  }
  if (command === COMMAND.PREPARE) {
    const lock = readStaticLibraryLock(repoRoot)
    for (const library of selection) await prepareSource(library, lock[library])
    return
  }
  console.log(JSON.stringify(await build(selection), null, 2))
}

await main(process.argv.slice(2))
