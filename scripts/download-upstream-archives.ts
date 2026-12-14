import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { releaseDownload } from "@waffle-os/runtime/tooling"
import { readCacheFileSafe, writeCacheFileAtomic } from "../tools/runtime-bootstrap.ts"
import {
  cachedUpstreamArchiveFilename,
  isUpstreamArchiveFamily,
  pinnedUpstreamArchivesForFamily as resolvePinnedUpstreamArchives,
  UPSTREAM_ARCHIVE_FAMILIES,
  type PinnedUpstreamArchive,
  type UpstreamArchiveFamily,
} from "../tools/offline/upstream-archives.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const DOWNLOAD_TIMEOUT_MS = 120_000

export { cachedUpstreamArchiveFilename, type PinnedUpstreamArchive }

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function pinnedUpstreamArchivesForFamily(
  family: UpstreamArchiveFamily,
  repoRoot = REPO_ROOT,
): readonly PinnedUpstreamArchive[] {
  return resolvePinnedUpstreamArchives(family, repoRoot)
}

export async function downloadPinnedUpstreamArchives(
  family: UpstreamArchiveFamily,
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
  const archives = pinnedUpstreamArchivesForFamily(family, repoRoot)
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
  readonly family: UpstreamArchiveFamily
  readonly outDir: string
} {
  const familyArg = argv[0]
  assert.ok(
    familyArg && isUpstreamArchiveFamily(familyArg),
    `Usage: bun scripts/download-upstream-archives.ts <${UPSTREAM_ARCHIVE_FAMILIES.join("|")}> --out-dir <dir>`,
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
  return { family: familyArg, outDir: resolve(outDir) }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const args = parseCliArgs(process.argv.slice(2))
  const results = await downloadPinnedUpstreamArchives(args.family, args.outDir)
  console.log(JSON.stringify({ family: args.family, archives: results }))
}
