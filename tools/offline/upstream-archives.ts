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
  FAMILY.COREUTILS,
  FAMILY.DASH,
  FAMILY.DIFFUTILS,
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

/** The archive fields a source lock records. */
interface ArchivePin {
  readonly archive: string
  readonly archiveSha256: string
  readonly archiveBytes?: number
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

export function pinnedArchive(label: string, pin: ArchivePin): PinnedUpstreamArchive {
  return {
    label,
    url: pin.archive,
    sha256: pin.archiveSha256,
    bytes: assertPositiveArchiveBytes(pin.archiveBytes, label),
  }
}

/** Pinned archives of the given static libraries, labelled `static-libs/<library>`. */
export function pinnedStaticLibraryArchives(
  repoRoot: string,
  libraries: readonly StaticLibrary[],
): readonly PinnedUpstreamArchive[] {
  const lock = readStaticLibraryLock(repoRoot)
  return libraries.map((library) =>
    pinnedArchive(`${STATIC_LIBS_ARCHIVE_SOURCE}/${library}`, lock[library]),
  )
}

/** Archives a family only builds native test oracles from. They are not part of its source bundle. */
export function pinnedOracleArchivesForFamily(
  family: UpstreamArchiveFamily,
  repoRoot: string,
): readonly PinnedUpstreamArchive[] {
  if (family !== FAMILY.COREUTILS) return []
  const pin = readPackageJson(repoRoot, family, "scripts/gnu-date-source.json") as ArchivePin
  return [pinnedArchive("coreutils/gnu-oracle", pin)]
}

function readPackageJson(repoRoot: string, family: UpstreamArchiveFamily, path: string): unknown {
  return JSON.parse(readFileSync(resolve(repoRoot, "packages", family, path), "utf8"))
}

export function pinnedUpstreamArchivesForFamily(
  family: UpstreamArchiveFamily,
  repoRoot: string,
): readonly PinnedUpstreamArchive[] {
  return familyOwnArchives(family, repoRoot).concat(
    pinnedStaticLibraryArchives(repoRoot, FAMILY_STATIC_LIBRARIES[family] ?? []),
  )
}

function pinnedArchives(
  owner: string,
  pins: Readonly<Record<string, ArchivePin>>,
): readonly PinnedUpstreamArchive[] {
  return Object.entries(pins)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([key, pin]) => pinnedArchive(`${owner}/${key}`, pin))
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
  if (family === FAMILY.COREUTILS) {
    const lock = readPackageJson(repoRoot, family, "provenance/clear.source.json")
    return [pinnedArchive("coreutils/ncurses", (lock as { upstream: ArchivePin }).upstream)]
  }
  const lock = readPackageJson(repoRoot, family, "sources.lock.json")
  if (family === FAMILY.JQ || family === FAMILY.DIFFUTILS) {
    return [pinnedArchive(family, (lock as { upstream: ArchivePin }).upstream)]
  }
  const { upstream } = lock as { readonly upstream: Readonly<Record<string, ArchivePin>> }
  return pinnedArchives(family, upstream)
}

/**
 * Blender's own archive, the Python packages it ships and what it links: CPython, libepoxy and the
 * static libraries. Blender is not a release family yet, so it is not in `UPSTREAM_ARCHIVE_FAMILIES`.
 */
export function pinnedBlenderArchives(repoRoot: string): readonly PinnedUpstreamArchive[] {
  const blender = JSON.parse(
    readFileSync(resolve(repoRoot, "packages/blender/sources.lock.json"), "utf8"),
  ) as Readonly<Record<"upstream" | "pythonPackages", Readonly<Record<string, ArchivePin>>>>
  const epoxy = JSON.parse(
    readFileSync(resolve(repoRoot, "packages/epoxy-wink/sources.lock.json"), "utf8"),
  ) as { readonly upstreams: Readonly<Record<string, ArchivePin>> }
  const libraries = staticLibraryClosure(readStaticLibraryLock(repoRoot), BLENDER_STATIC_LIBRARIES)
  return pinnedArchives(FAMILY.BLENDER, blender.upstream).concat(
    pinnedArchives("blender-python", blender.pythonPackages),
    familyOwnArchives(FAMILY.PYTHON, repoRoot),
    pinnedArchives("epoxy-wink", epoxy.upstreams),
    pinnedStaticLibraryArchives(repoRoot, libraries),
  )
}
