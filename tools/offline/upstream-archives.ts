import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { BLENDER_STATIC_LIBRARIES } from "../blender-inputs.ts"
import { PYTHON_UPSTREAM_ARCHIVE } from "../payloads/python-descriptor.ts"
import { FAMILY } from "../release-schema.ts"
import {
  FAMILY_STATIC_LIBRARIES,
  STATIC_LIBS_ARCHIVE_SOURCE,
  readStaticLibraryLock,
  staticLibraryClosure,
  type StaticLibrary,
} from "../static-libraries.ts"

export const UPSTREAM_ARCHIVE_FAMILIES = [
  FAMILY.BASH,
  FAMILY.DASH,
  FAMILY.GIT_WASI,
  FAMILY.JQ,
  FAMILY.PYTHON,
  FAMILY.TAR,
] as const

export type UpstreamArchiveFamily = (typeof UPSTREAM_ARCHIVE_FAMILIES)[number]

export interface PinnedUpstreamArchive {
  readonly label: string
  readonly url: string
  readonly sha256: string
  readonly bytes: number
}

export function isUpstreamArchiveFamily(value: string): value is UpstreamArchiveFamily {
  return (UPSTREAM_ARCHIVE_FAMILIES as readonly string[]).includes(value)
}

export function cachedUpstreamArchiveFilename(sha256: string): string {
  return `${sha256}.archive`
}

export function upstreamArchiveEntryPath(sha256: string): string {
  return `upstream/${cachedUpstreamArchiveFilename(sha256)}`
}

function assertPositiveArchiveBytes(value: unknown, label: string): number {
  assert.ok(
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
    `${label} lock is missing a positive integer archiveBytes pin`,
  )
  return value
}

/** Pinned archives of the given static libraries, labelled `static-libs/<library>`. */
export function pinnedStaticLibraryArchives(
  repoRoot: string,
  libraries: readonly StaticLibrary[],
): readonly PinnedUpstreamArchive[] {
  const lock = readStaticLibraryLock(repoRoot)
  return libraries.map((library) => {
    const pin = lock[library]
    const label = `${STATIC_LIBS_ARCHIVE_SOURCE}/${library}`
    return {
      label,
      url: pin.archive,
      sha256: pin.archiveSha256,
      bytes: assertPositiveArchiveBytes(pin.archiveBytes, label),
    }
  })
}

export function pinnedUpstreamArchivesForFamily(
  family: UpstreamArchiveFamily,
  repoRoot: string,
): readonly PinnedUpstreamArchive[] {
  return familyOwnArchives(family, repoRoot).concat(
    pinnedStaticLibraryArchives(repoRoot, FAMILY_STATIC_LIBRARIES[family] ?? []),
  )
}

interface ArchivePin {
  readonly archive: string
  readonly archiveSha256: string
  readonly archiveBytes: number
}

function pinnedArchives(
  owner: string,
  pins: Readonly<Record<string, ArchivePin>>,
): readonly PinnedUpstreamArchive[] {
  return Object.entries(pins)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([key, pin]) => ({
      label: `${owner}/${key}`,
      url: pin.archive,
      sha256: pin.archiveSha256,
      bytes: assertPositiveArchiveBytes(pin.archiveBytes, `${owner}/${key}`),
    }))
}

function familyOwnArchives(
  family: UpstreamArchiveFamily,
  repoRoot: string,
): readonly PinnedUpstreamArchive[] {
  if (family === FAMILY.PYTHON) {
    return [
      {
        label: PYTHON_UPSTREAM_ARCHIVE.label,
        url: PYTHON_UPSTREAM_ARCHIVE.url,
        sha256: PYTHON_UPSTREAM_ARCHIVE.sha256,
        bytes: assertPositiveArchiveBytes(
          PYTHON_UPSTREAM_ARCHIVE.bytes,
          PYTHON_UPSTREAM_ARCHIVE.label,
        ),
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
        label: FAMILY.JQ,
        url: upstream.archive,
        sha256: upstream.archiveSha256,
        bytes: assertPositiveArchiveBytes(upstream.archiveBytes, FAMILY.JQ),
      },
    ]
  }
  return pinnedArchives(family, raw.upstream as Readonly<Record<string, ArchivePin>>)
}

/**
 * Blender's own archive and those of the packages it links: CPython, libepoxy and the static
 * libraries. Blender is not a release family yet, so it is not in `UPSTREAM_ARCHIVE_FAMILIES`.
 */
export function pinnedBlenderArchives(repoRoot: string): readonly PinnedUpstreamArchive[] {
  const blender = JSON.parse(
    readFileSync(resolve(repoRoot, "packages/blender/sources.lock.json"), "utf8"),
  ) as { readonly upstream: Readonly<Record<string, ArchivePin>> }
  const epoxy = JSON.parse(
    readFileSync(resolve(repoRoot, "packages/epoxy-wink/sources.lock.json"), "utf8"),
  ) as { readonly upstreams: Readonly<Record<string, ArchivePin>> }
  const libraries = staticLibraryClosure(readStaticLibraryLock(repoRoot), BLENDER_STATIC_LIBRARIES)
  return pinnedArchives(FAMILY.BLENDER, blender.upstream).concat(
    familyOwnArchives(FAMILY.PYTHON, repoRoot),
    pinnedArchives("epoxy-wink", epoxy.upstreams),
    pinnedStaticLibraryArchives(repoRoot, libraries),
  )
}
