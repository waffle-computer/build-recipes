import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { releaseDownload } from "@waffle-os/runtime/tooling"
import { pythonSource } from "../packages/python/scripts/python-source.ts"
import { FAMILY } from "../tools/release-schema.ts"
import { readCacheFileSafe, writeCacheFileAtomic } from "../tools/runtime-bootstrap.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const DOWNLOAD_TIMEOUT_MS = 120_000

const AUTHENTICATED_ARCHIVE_FAMILIES = [
  FAMILY.GIT_WASI,
  FAMILY.JQ,
  FAMILY.PYTHON,
  FAMILY.TAR,
] as const
type AuthenticatedArchiveFamily = (typeof AUTHENTICATED_ARCHIVE_FAMILIES)[number]

export interface PinnedUpstreamArchive {
  readonly label: string
  readonly url: string
  readonly sha256: string
  readonly bytes: number
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function isAuthenticatedArchiveFamily(value: string): value is AuthenticatedArchiveFamily {
  return (AUTHENTICATED_ARCHIVE_FAMILIES as readonly string[]).includes(value)
}

function assertPositiveArchiveBytes(value: unknown, label: string): number {
  assert.ok(
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
    `${label} lock is missing a positive integer archiveBytes pin`,
  )
  return value
}

export function pinnedUpstreamArchivesForFamily(
  family: AuthenticatedArchiveFamily,
  repoRoot = REPO_ROOT,
): readonly PinnedUpstreamArchive[] {
  if (family === FAMILY.PYTHON) {
    return [
      {
        label: "cpython",
        url: pythonSource.archiveUrl,
        sha256: pythonSource.archiveSha256,
        bytes: assertPositiveArchiveBytes(pythonSource.archiveBytes, "cpython"),
      },
    ]
  }
  const lockPath = resolve(repoRoot, "packages", family, "sources.lock.json")
  const raw = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>
  if (family === FAMILY.JQ) {
    const upstream = raw.upstream as {
      readonly archive: string
      readonly archiveSha256: string
      readonly archiveBytes: number
    }
    return [
      {
        label: "jq",
        url: upstream.archive,
        sha256: upstream.archiveSha256,
        bytes: assertPositiveArchiveBytes(upstream.archiveBytes, "jq"),
      },
    ]
  }
  const upstream = raw.upstream as Record<
    string,
    {
      readonly archive: string
      readonly archiveSha256: string
      readonly archiveBytes: number
    }
  >
  return Object.entries(upstream)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => ({
      label: `${family}/${key}`,
      url: entry.archive,
      sha256: entry.archiveSha256,
      bytes: assertPositiveArchiveBytes(entry.archiveBytes, `${family}/${key}`),
    }))
}

export function cachedUpstreamArchiveFilename(sha256: string): string {
  return `${sha256}.archive`
}

export async function downloadPinnedUpstreamArchives(
  family: AuthenticatedArchiveFamily,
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
  readonly family: AuthenticatedArchiveFamily
  readonly outDir: string
} {
  const familyArg = argv[0]
  assert.ok(
    familyArg && isAuthenticatedArchiveFamily(familyArg),
    `Usage: bun scripts/download-upstream-archives.ts <${AUTHENTICATED_ARCHIVE_FAMILIES.join("|")}> --out-dir <dir>`,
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
