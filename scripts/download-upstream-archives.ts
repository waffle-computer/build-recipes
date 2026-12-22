import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { downloadPinnedArchive } from "../tools/offline/archive-download.ts"
import {
  cachedUpstreamArchiveFilename,
  GPU_STACK_ARCHIVE_SOURCE,
  pinnedGpuStackArchives,
  pinnedOracleArchivesForFamily,
  pinnedStaticLibraryArchives,
  pinnedUpstreamArchivesForFamily as resolvePinnedUpstreamArchives,
  UPSTREAM_ARCHIVE_FAMILIES,
  type PinnedUpstreamArchive,
  type UpstreamArchiveFamily,
} from "../tools/offline/upstream-archives.ts"
import { readCacheFileSafe, sha256Hex, writeCacheFileAtomic } from "../tools/runtime-bootstrap.ts"
import { STATIC_LIBRARY, STATIC_LIBS_ARCHIVE_SOURCE } from "../tools/static-libraries.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

export { cachedUpstreamArchiveFilename, type PinnedUpstreamArchive }

/**
 * A family's own archives plus its static libraries, everything Blender links, or every
 * packages/static-libs pin, or what the GPU stack builds fetch.
 */
export type UpstreamArchiveSource =
  | UpstreamArchiveFamily
  | typeof STATIC_LIBS_ARCHIVE_SOURCE
  | typeof GPU_STACK_ARCHIVE_SOURCE

const UPSTREAM_ARCHIVE_SOURCES: readonly UpstreamArchiveSource[] = (
  UPSTREAM_ARCHIVE_FAMILIES as readonly UpstreamArchiveSource[]
).concat(STATIC_LIBS_ARCHIVE_SOURCE, GPU_STACK_ARCHIVE_SOURCE)

function isUpstreamArchiveSource(value: string): value is UpstreamArchiveSource {
  return (UPSTREAM_ARCHIVE_SOURCES as readonly string[]).includes(value)
}

export function pinnedUpstreamArchivesForFamily(
  family: UpstreamArchiveFamily,
  repoRoot = REPO_ROOT,
): readonly PinnedUpstreamArchive[] {
  return resolvePinnedUpstreamArchives(family, repoRoot)
}

export function pinnedUpstreamArchivesForSource(
  source: UpstreamArchiveSource,
  repoRoot = REPO_ROOT,
): readonly PinnedUpstreamArchive[] {
  if (source === STATIC_LIBS_ARCHIVE_SOURCE) {
    return pinnedStaticLibraryArchives(repoRoot, Object.values(STATIC_LIBRARY))
  }
  if (source === GPU_STACK_ARCHIVE_SOURCE) return pinnedGpuStackArchives(repoRoot)
  return pinnedUpstreamArchivesForFamily(source, repoRoot).concat(
    pinnedOracleArchivesForFamily(source, repoRoot),
  )
}

/** Names the CI cache after the archives it holds, so only a changed archive pin misses it. */
export function upstreamArchiveCacheKey(
  source: UpstreamArchiveSource,
  repoRoot = REPO_ROOT,
): string {
  const digests = pinnedUpstreamArchivesForSource(source, repoRoot).map((pin) => pin.sha256)
  const identity = createHash("sha256").update(digests.toSorted().join("\n")).digest("hex")
  return `upstream-archives-${source}-${identity}`
}

export async function downloadPinnedUpstreamArchives(
  source: UpstreamArchiveSource,
  outDir: string,
  repoRoot = REPO_ROOT,
): Promise<
  readonly {
    readonly label: string
    readonly path: string
    readonly sha256: string
    readonly cached: boolean
  }[]
> {
  const resolvedOut = resolve(outDir)
  mkdirSync(resolvedOut, { recursive: true })
  const archives = pinnedUpstreamArchivesForSource(source, repoRoot)
  const results: {
    readonly label: string
    readonly path: string
    readonly sha256: string
    readonly cached: boolean
  }[] = []

  for (const archive of archives) {
    const fileName = cachedUpstreamArchiveFilename(archive.sha256)
    const filePath = join(resolvedOut, fileName)
    const existing = readCacheFileSafe(filePath)
    if (
      existing &&
      existing.byteLength === archive.bytes &&
      sha256Hex(existing) === archive.sha256
    ) {
      results.push({ label: archive.label, path: filePath, sha256: archive.sha256, cached: true })
      continue
    }
    writeCacheFileAtomic(resolvedOut, fileName, await downloadPinnedArchive(archive))
    results.push({ label: archive.label, path: filePath, sha256: archive.sha256, cached: false })
  }
  return results
}

const CLI_OPTION = { OUT_DIR: "--out-dir", CACHE_KEY: "--cache-key" } as const

export type DownloadCliArgs =
  | { readonly source: UpstreamArchiveSource; readonly cacheKey: true }
  | { readonly source: UpstreamArchiveSource; readonly cacheKey: false; readonly outDir: string }

export function parseCliArgs(argv: readonly string[]): DownloadCliArgs {
  const [source, option, outDir, ...rest] = argv
  const usage = `Usage: bun scripts/download-upstream-archives.ts <${UPSTREAM_ARCHIVE_SOURCES.join("|")}> (${CLI_OPTION.OUT_DIR} <dir> | ${CLI_OPTION.CACHE_KEY})`
  assert.ok(source && isUpstreamArchiveSource(source), usage)
  if (option === CLI_OPTION.CACHE_KEY) {
    assert.equal(outDir, undefined, usage)
    return { source, cacheKey: true }
  }
  assert.ok(option === CLI_OPTION.OUT_DIR && outDir && rest.length === 0, usage)
  return { source, cacheKey: false, outDir: resolve(outDir) }
}

async function main(args: DownloadCliArgs): Promise<void> {
  if (args.cacheKey) {
    console.log(upstreamArchiveCacheKey(args.source))
    return
  }
  const archives = await downloadPinnedUpstreamArchives(args.source, args.outDir)
  console.log(JSON.stringify({ source: args.source, archives }))
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) await main(parseCliArgs(process.argv.slice(2)))
