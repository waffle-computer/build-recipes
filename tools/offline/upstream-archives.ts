import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { runtimeBuildInputs } from "@waffle-os/runtime/tooling"
import { assertLowerHex40, assertLowerHex64, assertNonEmptyString } from "../json-strict.ts"
import { LINKED_LIBRARY, systemLibrary } from "../notices/library-notices.ts"
import { goModuleUrl, type GoModulePin, type GoSourceLock } from "./go-archives.ts"
import { PYTHON_UPSTREAM_ARCHIVE } from "../payloads/python-descriptor.ts"
import { FAMILY, RUST_SDK_LIBRARY, usesRustSdk, type KnownFamily } from "../release-schema.ts"
import {
  FAMILY_STATIC_LIBRARIES,
  STATIC_LIBS_ARCHIVE_SOURCE,
  BLENDER_STATIC_LIBRARIES,
  readStaticLibraryLock,
  staticLibraryClosure,
  type StaticLibrary,
} from "../static-libraries.ts"

export const UPSTREAM_ARCHIVE_FAMILIES = [
  FAMILY.BASH,
  FAMILY.BINUTILS,
  FAMILY.BLENDER,
  FAMILY.BTOP,
  FAMILY.COREUTILS,
  FAMILY.DASH,
  FAMILY.DIFFUTILS,
  FAMILY.FASTFETCH,
  FAMILY.FILE,
  FAMILY.FINDUTILS,
  FAMILY.GIT_WASI,
  FAMILY.GREP,
  FAMILY.GZIP,
  FAMILY.JQ,
  FAMILY.LESS,
  FAMILY.LIBARCHIVE,
  FAMILY.MAKE,
  FAMILY.PATCH,
  FAMILY.PYTHON,
  FAMILY.SED,
  FAMILY.SQLITE3,
  FAMILY.TAR,
  FAMILY.TREE,
  FAMILY.UTIL_LINUX,
  FAMILY.XAN,
  FAMILY.YQ,
] as const

/** What every GPU stack build fetches as an archive: libepoxy and the Wayland SDK's upstreams. */
export const GPU_STACK_ARCHIVE_SOURCE = "gpu-stack"
/** These hosts have been slower than the default limit allows. */
const GPU_STACK_DOWNLOAD_TIMEOUT_MS = 180_000

export type UpstreamArchiveFamily = (typeof UPSTREAM_ARCHIVE_FAMILIES)[number]

export interface PinnedUpstreamArchive {
  readonly label: string
  readonly url: string
  readonly sha256: string
  readonly bytes: number
  /** Limit for one download of this archive, headers and body, where the default is too short. */
  readonly downloadTimeoutMs?: number
}

/** The archive fields a source lock records. */
interface ArchivePin {
  readonly archive: string
  readonly archiveSha256: string
  readonly archiveBytes?: number
}

/** Families built from GitHub's archive of one commit. */
const COMMIT_ARCHIVE_REPOSITORIES = {
  [FAMILY.BTOP]: "aristocratos/btop",
  [FAMILY.FASTFETCH]: "fastfetch-cli/fastfetch",
  [FAMILY.TREE]: "Old-Man-Programmer/tree",
} as const

function isCommitArchiveFamily(
  family: UpstreamArchiveFamily,
): family is keyof typeof COMMIT_ARCHIVE_REPOSITORIES {
  return Object.hasOwn(COMMIT_ARCHIVE_REPOSITORIES, family)
}

export function isUpstreamArchiveFamily(value: string): value is UpstreamArchiveFamily {
  return (UPSTREAM_ARCHIVE_FAMILIES as readonly string[]).includes(value)
}

export function cachedUpstreamArchiveFilename(sha256: string): string {
  return `${sha256}.archive`
}

/** Where CI restores a source's archives, and where the GPU stack builders keep their downloads. */
export function upstreamArchiveCacheDir(repoRoot: string, source: string): string {
  return resolve(repoRoot, ".waffle-cache/upstream-archives", source)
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
  if (family === FAMILY.BLENDER) return pinnedBlenderArchives(repoRoot)
  return familyOwnArchives(family, repoRoot).concat(
    pinnedStaticLibraryArchives(repoRoot, FAMILY_STATIC_LIBRARIES[family] ?? []),
    usesRustSdk(family) ? [RUST_SDK_LIBRARY.archive] : [],
  )
}

export function pinnedUpstreamArchivesForReleaseFamily(
  family: KnownFamily,
  repoRoot: string,
): readonly PinnedUpstreamArchive[] {
  return isUpstreamArchiveFamily(family) ? pinnedUpstreamArchivesForFamily(family, repoRoot) : []
}

function pinnedArchives(
  owner: string,
  pins: Readonly<Record<string, ArchivePin>>,
): readonly PinnedUpstreamArchive[] {
  const entries = Object.entries(pins)
  entries.sort(([left], [right]) => left.localeCompare(right))
  return entries.map(([key, pin]) => pinnedArchive(`${owner}/${key}`, pin))
}

/** The archive of one Go module, from Go's module proxy. */
export function goModuleArchive(module: GoModulePin): PinnedUpstreamArchive {
  const { path, version } = module
  return pinnedArchive(`${path} ${version}`, { ...module, archive: goModuleUrl(module) })
}

/** Everything a Go program is built from: its source, the compiler and every module it links. */
function goProgramArchives(
  family: UpstreamArchiveFamily,
  { upstream, go, modules }: GoSourceLock,
): readonly PinnedUpstreamArchive[] {
  const commit = assertLowerHex40(upstream.commit, `${family} commit`)
  const { url } = upstream.archive
  assert.ok(url.endsWith(`/tar.gz/${commit}`), `${family} archive ${url} isn't ${commit}`)
  return [upstream.archive, pinnedArchive(go.version, go)].concat(modules.map(goModuleArchive))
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
    const clearLock = readPackageJson(repoRoot, family, "provenance/clear.source.json") as {
      readonly upstream: ArchivePin
    }
    const icuLock = readPackageJson(
      repoRoot,
      family,
      "vendor/icu-collator-data/provenance.json",
    ) as {
      readonly archive: string
      readonly upstreamCrateSha256: string
      readonly archiveBytes: number
    }
    return [
      pinnedArchive("coreutils/ncurses", clearLock.upstream),
      pinnedArchive("coreutils/icu-collator-data", {
        archive: icuLock.archive,
        archiveSha256: icuLock.upstreamCrateSha256,
        archiveBytes: icuLock.archiveBytes,
      }),
    ]
  }
  const lock = readPackageJson(repoRoot, family, "sources.lock.json")
  if (family === FAMILY.LESS) {
    const clear = readPackageJson(repoRoot, FAMILY.COREUTILS, "provenance/clear.source.json") as {
      upstream: ArchivePin
    }
    return [
      pinnedArchive(family, (lock as { upstream: ArchivePin }).upstream),
      pinnedArchive("coreutils/ncurses", clear.upstream),
    ]
  }
  if (isCommitArchiveFamily(family)) {
    const { upstream } = lock as { upstream: { commit: string; archive: PinnedUpstreamArchive } }
    const commit = assertLowerHex40(upstream.commit, `${family} commit`)
    const { label, url, sha256, bytes } = upstream.archive
    const repository = COMMIT_ARCHIVE_REPOSITORIES[family]
    assert.equal(url, `https://codeload.github.com/${repository}/tar.gz/${commit}`)
    return [
      {
        label: assertNonEmptyString(label, `${family} archive label`),
        url,
        sha256: assertLowerHex64(sha256, `${family} archive`),
        bytes: assertPositiveArchiveBytes(bytes, family),
      },
    ]
  }
  if (systemLibrary(family) === LINKED_LIBRARY.GO_STD) {
    return goProgramArchives(family, lock as GoSourceLock)
  }
  if (
    family === FAMILY.BINUTILS ||
    family === FAMILY.DIFFUTILS ||
    family === FAMILY.FINDUTILS ||
    family === FAMILY.GZIP ||
    family === FAMILY.JQ ||
    family === FAMILY.MAKE ||
    family === FAMILY.PATCH ||
    family === FAMILY.SED ||
    family === FAMILY.SQLITE3
  ) {
    return [pinnedArchive(family, (lock as { upstream: ArchivePin }).upstream)]
  }
  if (family === FAMILY.UTIL_LINUX || family === FAMILY.XAN) {
    const { archive } = (lock as { upstream: { archive: PinnedUpstreamArchive } }).upstream
    return [{ ...archive, bytes: assertPositiveArchiveBytes(archive.bytes, family) }]
  }
  const { upstream } = lock as { readonly upstream: Readonly<Record<string, ArchivePin>> }
  return pinnedArchives(family, upstream)
}

/** The graphics locks pin URLs and digests. The measured lengths are in Blender's lock. */
type ArchiveSizes = Readonly<Record<string, number>>

function winkArchives(repoRoot: string, sizes: ArchiveSizes): readonly PinnedUpstreamArchive[] {
  const wink = JSON.parse(
    readFileSync(resolve(repoRoot, "packages/wink/sources.lock.json"), "utf8"),
  ) as {
    readonly upstreams: Readonly<Record<string, ArchivePin>>
  }
  return Object.entries(wink.upstreams).map(([name, pin]) =>
    pinnedArchive("wink/" + name, { ...pin, archiveBytes: sizes[name]! }),
  )
}

function waylandArchives(repoRoot: string, sizes: ArchiveSizes): readonly PinnedUpstreamArchive[] {
  const sdk = JSON.parse(
    readFileSync(resolve(repoRoot, "packages/webgpu-sdk/sources.lock.json"), "utf8"),
  ) as {
    readonly runtimeInputs: { readonly waylandSdkSources: string }
    readonly waylandUpstreams: Readonly<Record<string, unknown>>
  }
  const path = resolve(runtimeBuildInputs().root, sdk.runtimeInputs.waylandSdkSources)
  const wayland = JSON.parse(readFileSync(path, "utf8")) as Record<
    string,
    { url: string; sha256: string }
  >
  return Object.keys(sdk.waylandUpstreams).map((name) => {
    const pin = wayland[name]
    assert.ok(pin, `No runtime archive for ${name}`)
    const archive = pinnedArchive("webgpu-sdk/" + name, {
      archive: pin.url,
      archiveSha256: pin.sha256,
      archiveBytes: sizes[name]!,
    })
    return { ...archive, downloadTimeoutMs: GPU_STACK_DOWNLOAD_TIMEOUT_MS }
  })
}

function epoxyArchives(repoRoot: string): readonly PinnedUpstreamArchive[] {
  const epoxy = JSON.parse(
    readFileSync(resolve(repoRoot, "packages/epoxy-wink/sources.lock.json"), "utf8"),
  ) as { readonly upstreams: Readonly<Record<string, ArchivePin>> }
  return pinnedArchives("epoxy-wink", epoxy.upstreams).map((archive) => ({
    ...archive,
    downloadTimeoutMs: GPU_STACK_DOWNLOAD_TIMEOUT_MS,
  }))
}

interface BlenderLock {
  readonly upstream: Readonly<Record<string, ArchivePin>>
  readonly pythonPackages: Readonly<Record<string, ArchivePin>>
  readonly graphicsArchiveBytes: ArchiveSizes
}

function readBlenderLock(repoRoot: string): BlenderLock {
  return readPackageJson(repoRoot, FAMILY.BLENDER, "sources.lock.json") as BlenderLock
}

/** Wink and Tint are not here: their builds clone git revisions, and only when their own cache misses. */
export function pinnedGpuStackArchives(repoRoot: string): readonly PinnedUpstreamArchive[] {
  const { graphicsArchiveBytes } = readBlenderLock(repoRoot)
  return epoxyArchives(repoRoot).concat(waylandArchives(repoRoot, graphicsArchiveBytes))
}

export function pinnedGpuStackArchive(repoRoot: string, label: string): PinnedUpstreamArchive {
  const archive = pinnedGpuStackArchives(repoRoot).find((pin) => pin.label === label)
  assert.ok(archive, `No GPU stack archive is labelled ${label}`)
  return archive
}

/** Blender and all linked sources, before the family joins the release catalog. */
export function pinnedBlenderArchives(repoRoot: string): readonly PinnedUpstreamArchive[] {
  const blender = readBlenderLock(repoRoot)
  const libraries = staticLibraryClosure(readStaticLibraryLock(repoRoot), BLENDER_STATIC_LIBRARIES)
  return pinnedArchives(FAMILY.BLENDER, blender.upstream).concat(
    pinnedArchives("blender-python", blender.pythonPackages),
    familyOwnArchives(FAMILY.PYTHON, repoRoot),
    epoxyArchives(repoRoot),
    winkArchives(repoRoot, blender.graphicsArchiveBytes),
    waylandArchives(repoRoot, blender.graphicsArchiveBytes),
    pinnedStaticLibraryArchives(repoRoot, libraries),
  )
}
