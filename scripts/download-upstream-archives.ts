import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { releaseDownload } from "@waffle-os/runtime/tooling"
import { readCacheFileSafe, writeCacheFileAtomic } from "../tools/runtime-bootstrap.ts"
import {
  cachedUpstreamArchiveFilename,
  pinnedBlenderArchives,
  pinnedStaticLibraryArchives,
  pinnedUpstreamArchivesForFamily as resolvePinnedUpstreamArchives,
  UPSTREAM_ARCHIVE_FAMILIES,
  type PinnedUpstreamArchive,
  type UpstreamArchiveFamily,
} from "../tools/offline/upstream-archives.ts"
import { FAMILY } from "../tools/release-schema.ts"
import { STATIC_LIBRARY, STATIC_LIBS_ARCHIVE_SOURCE } from "../tools/static-libraries.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const DOWNLOAD_TIMEOUT_MS = 120_000

export { cachedUpstreamArchiveFilename, type PinnedUpstreamArchive }

/**
 * A family's own archives plus its static libraries, everything Blender links, or every
 * packages/static-libs pin.
 */
export type UpstreamArchiveSource =
  | UpstreamArchiveFamily
  | typeof FAMILY.BLENDER
  | typeof STATIC_LIBS_ARCHIVE_SOURCE

const UPSTREAM_ARCHIVE_SOURCES: readonly UpstreamArchiveSource[] = (
  UPSTREAM_ARCHIVE_FAMILIES as readonly UpstreamArchiveSource[]
).concat(FAMILY.BLENDER, STATIC_LIBS_ARCHIVE_SOURCE)

function isUpstreamArchiveSource(value: string): value is UpstreamArchiveSource {
  return (UPSTREAM_ARCHIVE_SOURCES as readonly string[]).includes(value)
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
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
  if (source === FAMILY.BLENDER) return pinnedBlenderArchives(repoRoot)
  return pinnedUpstreamArchivesForFamily(source, repoRoot)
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
    const response = await releaseDownload(archive.url, { timeoutMs: DOWNLOAD_TIMEOUT_MS })
    assert.ok(response.ok, `${archive.label} archive download failed: HTTP ${response.status}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    assert.equal(bytes.byteLength, archive.bytes, `${archive.label} archive size mismatch`)
    assert.equal(sha256Hex(bytes), archive.sha256, `${archive.label} archive SHA-256 mismatch`)
    writeCacheFileAtomic(resolvedOut, fileName, bytes)
    results.push({ label: archive.label, path: filePath, sha256: archive.sha256, cached: false })
  }
  return results
}

export function parseCliArgs(argv: readonly string[]): {
  readonly source: UpstreamArchiveSource
  readonly outDir: string
} {
  const sourceArg = argv[0]
  assert.ok(
    sourceArg && isUpstreamArchiveSource(sourceArg),
    `Usage: bun scripts/download-upstream-archives.ts <${UPSTREAM_ARCHIVE_SOURCES.join("|")}> --out-dir <dir>`,
  )
  let outDir: string | undefined
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--out-dir") {
      outDir = argv[++i]
      assert.ok(outDir, "Missing value for --out-dir")
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  assert.ok(outDir, "Missing --out-dir")
  return { source: sourceArg, outDir: resolve(outDir) }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const args = parseCliArgs(process.argv.slice(2))
  const results = await downloadPinnedUpstreamArchives(args.source, args.outDir)
  console.log(JSON.stringify({ source: args.source, archives: results }))
}
