import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { WASI_THREADS_TARGET, wasiTarget, type WasiTarget } from "@waffle-os/runtime/tooling"
import {
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  assertPositiveSafeInt,
  parseStrictJson,
} from "./json-strict.ts"
import { FAMILY, type CanonicalFamily } from "./release-schema.ts"
import { compiledSourceNotices, type CompiledUpstream } from "./notices/compiled-sources.ts"

export const STATIC_LIBRARY = {
  ZLIB: "zlib",
  ZSTD: "zstd",
  BROTLI: "brotli",
  LIBDEFLATE: "libdeflate",
  LIBLZMA: "liblzma",
  MINIZIP_NG: "minizip-ng",
  BZIP2: "bzip2",
  SQLITE: "sqlite",
  LIBPNG: "libpng",
  LIBJPEG_TURBO: "libjpeg-turbo",
  LIBTIFF: "libtiff",
  IMATH: "imath",
  OPENJPH: "openjph",
  OPENEXR: "openexr",
  FREETYPE: "freetype",
  FMT: "fmt",
  ROBIN_MAP: "robin-map",
  PUGIXML: "pugixml",
  EXPAT: "expat",
  YAML_CPP: "yaml-cpp",
  PYSTRING: "pystring",
  ONETBB: "onetbb",
  EIGEN: "eigen",
  OPENSUBDIV: "opensubdiv",
  MANIFOLD: "manifold",
  OPENCOLORIO: "opencolorio",
  OPENIMAGEIO: "openimageio",
} as const

export type StaticLibrary = (typeof STATIC_LIBRARY)[keyof typeof STATIC_LIBRARY]

/** CI partitions: each group builds and tests in its own job. */
export const STATIC_LIBRARY_GROUP = {
  COMPRESSION: "compression",
  IMAGE: "image",
  TEXT: "text",
  COMPUTE: "compute",
  COLOR: "color",
} as const

export type StaticLibraryGroup = (typeof STATIC_LIBRARY_GROUP)[keyof typeof STATIC_LIBRARY_GROUP]

export const STATIC_LIBRARY_GROUPS: Readonly<Record<StaticLibraryGroup, readonly StaticLibrary[]>> =
  {
    [STATIC_LIBRARY_GROUP.COMPRESSION]: [
      STATIC_LIBRARY.ZLIB,
      STATIC_LIBRARY.ZSTD,
      STATIC_LIBRARY.BROTLI,
      STATIC_LIBRARY.LIBDEFLATE,
      STATIC_LIBRARY.LIBLZMA,
      STATIC_LIBRARY.MINIZIP_NG,
      STATIC_LIBRARY.BZIP2,
    ],
    [STATIC_LIBRARY_GROUP.IMAGE]: [
      STATIC_LIBRARY.LIBPNG,
      STATIC_LIBRARY.LIBJPEG_TURBO,
      STATIC_LIBRARY.LIBTIFF,
      STATIC_LIBRARY.IMATH,
      STATIC_LIBRARY.OPENJPH,
      STATIC_LIBRARY.OPENEXR,
    ],
    [STATIC_LIBRARY_GROUP.TEXT]: [
      STATIC_LIBRARY.FREETYPE,
      STATIC_LIBRARY.FMT,
      STATIC_LIBRARY.ROBIN_MAP,
      STATIC_LIBRARY.PUGIXML,
      STATIC_LIBRARY.EXPAT,
      STATIC_LIBRARY.YAML_CPP,
      STATIC_LIBRARY.PYSTRING,
      STATIC_LIBRARY.SQLITE,
    ],
    [STATIC_LIBRARY_GROUP.COMPUTE]: [
      STATIC_LIBRARY.ONETBB,
      STATIC_LIBRARY.EIGEN,
      STATIC_LIBRARY.OPENSUBDIV,
      STATIC_LIBRARY.MANIFOLD,
    ],
    [STATIC_LIBRARY_GROUP.COLOR]: [STATIC_LIBRARY.OPENCOLORIO, STATIC_LIBRARY.OPENIMAGEIO],
  }

export function isStaticLibraryGroup(value: string): value is StaticLibraryGroup {
  return (Object.values(STATIC_LIBRARY_GROUP) as readonly string[]).includes(value)
}

export const NATIVE_TARGET = "native" as const
export type StaticLibraryTarget = WasiTarget | typeof NATIVE_TARGET

export const STATIC_LIBS_PACKAGE_DIR = "packages/static-libs"
/** Upstream archive source name used by the download CLI and archive labels. */
export const STATIC_LIBS_ARCHIVE_SOURCE = "static-libs"
export const STATIC_LIBS_LOCK_PATH = `${STATIC_LIBS_PACKAGE_DIR}/sources.lock.json`
/** Shared driver inputs: every library build and every consumer key depends on these. */
export const STATIC_LIBS_DRIVER_FILES: readonly string[] = [
  `${STATIC_LIBS_PACKAGE_DIR}/package.json`,
  "tools/notices/compiled-notices.ts",
  "tools/notices/compiled-sources.ts",
  "tools/notices/generated-files.ts",
  "tools/notices/input-notices.ts",
  "tools/notices/library-sources.ts",
  "tools/notices/license-files.ts",
  "tools/notices/ninja-sources.ts",
  "tools/notices/printed-notices.ts",
  "tools/notices/source-notices.ts",
  "tools/offline/archive-download.ts",
  "tools/offline/build-paths.ts",
  "tools/pinned-source.ts",
  "tools/static-libraries.ts",
  "tools/staged-cache/static-library-key.ts",
]
export const STATIC_LIBS_DRIVER_TREES: readonly string[] = [`${STATIC_LIBS_PACKAGE_DIR}/scripts`]

/**
 * Program families that link libraries from packages/static-libs. Each list is the full
 * dependency closure, so source and key inputs can be derived without the lock.
 */
export const FAMILY_STATIC_LIBRARIES: Readonly<
  Partial<Record<CanonicalFamily, readonly StaticLibrary[]>>
> = {
  [FAMILY.FILE]: [STATIC_LIBRARY.ZLIB, STATIC_LIBRARY.BZIP2],
  [FAMILY.GIT_WASI]: [STATIC_LIBRARY.ZLIB],
  [FAMILY.LIBARCHIVE]: [
    STATIC_LIBRARY.BZIP2,
    STATIC_LIBRARY.LIBLZMA,
    STATIC_LIBRARY.ZLIB,
    STATIC_LIBRARY.ZSTD,
  ],
  [FAMILY.PYTHON]: [STATIC_LIBRARY.ZLIB, STATIC_LIBRARY.BZIP2, STATIC_LIBRARY.SQLITE],
  [FAMILY.TAR]: [STATIC_LIBRARY.ZLIB],
}

/** Static libraries Blender and its embedded interpreter link; each brings its own dependencies. */
const BLENDER_DIRECT_LIBRARIES: readonly StaticLibrary[] = [
  STATIC_LIBRARY.LIBJPEG_TURBO,
  STATIC_LIBRARY.LIBPNG,
  STATIC_LIBRARY.ZSTD,
  STATIC_LIBRARY.FMT,
  STATIC_LIBRARY.FREETYPE,
  STATIC_LIBRARY.OPENEXR,
  STATIC_LIBRARY.PUGIXML,
  STATIC_LIBRARY.ONETBB,
  STATIC_LIBRARY.MANIFOLD,
  STATIC_LIBRARY.EIGEN,
  STATIC_LIBRARY.OPENSUBDIV,
  STATIC_LIBRARY.OPENCOLORIO,
  STATIC_LIBRARY.OPENIMAGEIO,
]
export const BLENDER_STATIC_LIBRARIES = BLENDER_DIRECT_LIBRARIES.concat(
  FAMILY_STATIC_LIBRARIES[FAMILY.PYTHON] ?? [],
)

/**
 * Libraries whose license is copyleft (Eigen is MPL-2.0). Only copyleft opt-in families
 * (`COPYLEFT_OPT_IN_FAMILIES`) may link them; every other library must be permissive.
 */
export const COPYLEFT_STATIC_LIBRARIES: ReadonlySet<StaticLibrary> = new Set([STATIC_LIBRARY.EIGEN])

export interface StaticLibraryFile {
  /**
   * Path inside the extracted upstream archive (a license without a `url`), or the package (a
   * patch, or a license with one).
   */
  readonly path: string
  readonly sha256: string
}

export interface StaticLibraryLicense extends StaticLibraryFile {
  /**
   * Where the text comes from when it covers code of another project that the archive ported.
   * With a line range such as `#L1-L33`, `sha256` covers only those lines.
   */
  readonly url?: string
}

export interface StaticLibraryPin {
  readonly name: string
  readonly version: string
  readonly repository: string
  readonly tag: string
  readonly archive: string
  readonly archiveSha256: string
  readonly archiveBytes: number
  readonly spdx: string
  readonly selectedFrom?: string
  readonly licenses: readonly StaticLibraryLicense[]
  /**
   * The comments in the compiled files that say code came from somewhere else, with what that means
   * for the licenses. Only the phrases that `credits.ts` knows are found. A library without this
   * field is not checked.
   */
  readonly credits?: Readonly<Record<string, string>>
  readonly targets: readonly StaticLibraryTarget[]
  /**
   * Libraries installed before this one is configured: link dependencies plus anything its
   * upstream test programs need (libdeflate's tests compare against zlib).
   */
  readonly dependencies: readonly StaticLibrary[]
  readonly patches: readonly StaticLibraryFile[]
}

export type StaticLibraryLock = Readonly<Record<StaticLibrary, StaticLibraryPin>>

const PIN_KEYS = [
  "name",
  "version",
  "repository",
  "tag",
  "archive",
  "archiveSha256",
  "archiveBytes",
  "spdx",
  "selectedFrom",
  "licenses",
  "credits",
  "targets",
  "dependencies",
  "patches",
] as const

const STATIC_LIBRARY_SET: ReadonlySet<string> = new Set(Object.values(STATIC_LIBRARY))

export function isStaticLibrary(value: string): value is StaticLibrary {
  return STATIC_LIBRARY_SET.has(value)
}

const STATIC_LIBRARY_TARGETS: ReadonlySet<string> = new Set<StaticLibraryTarget>([
  wasiTarget,
  WASI_THREADS_TARGET,
  NATIVE_TARGET,
])

function parseTarget(value: unknown, label: string): StaticLibraryTarget {
  const text = assertNonEmptyString(value, label)
  assert.ok(STATIC_LIBRARY_TARGETS.has(text), `${label} is not a build target: ${text}`)
  return text as StaticLibraryTarget
}

function parseFile(record: Record<string, unknown>, label: string): StaticLibraryFile {
  return {
    path: assertNonEmptyString(record.path, `${label}.path`),
    sha256: assertLowerHex64(record.sha256, `${label}.sha256`),
  }
}

function parseFiles(value: unknown, label: string): StaticLibraryFile[] {
  assert.ok(Array.isArray(value), `${label} must be an array`)
  return value.map((entry, index) => {
    const at = `${label}[${index}]`
    return parseFile(assertPlainObject(entry, at, ["path", "sha256"]), at)
  })
}

function parseLicenses(value: unknown, label: string): StaticLibraryLicense[] {
  assert.ok(Array.isArray(value), `${label} must be an array`)
  return value.map((entry, index) => {
    const at = `${label}[${index}]`
    const record = assertPlainObject(entry, at, ["path", "sha256", "url"])
    const file = parseFile(record, at)
    if (record.url === undefined) return file
    return { ...file, url: assertNonEmptyString(record.url, `${at}.url`) }
  })
}

function parseCredits(value: unknown, label: string): Record<string, string> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), label)
  return Object.fromEntries(
    Object.entries(value).map(([credit, reason]) => [credit, assertNonEmptyString(reason, label)]),
  )
}

function parseDependencies(value: unknown, label: string): StaticLibrary[] {
  assert.ok(Array.isArray(value), `${label} must be an array`)
  return value.map((entry, index) => {
    const name = assertNonEmptyString(entry, `${label}[${index}]`)
    assert.ok(isStaticLibrary(name), `${label}[${index}] names an unknown library: ${name}`)
    return name
  })
}

function parsePin(library: StaticLibrary, value: unknown): StaticLibraryPin {
  const label = `${STATIC_LIBS_LOCK_PATH} upstream.${library}`
  const record = assertPlainObject(value, label, PIN_KEYS)
  assert.ok(Array.isArray(record.targets) && record.targets.length > 0, `${label}.targets is empty`)
  return {
    name: assertNonEmptyString(record.name, `${label}.name`),
    version: assertNonEmptyString(record.version, `${label}.version`),
    repository: assertNonEmptyString(record.repository, `${label}.repository`),
    tag: assertNonEmptyString(record.tag, `${label}.tag`),
    archive: assertNonEmptyString(record.archive, `${label}.archive`),
    archiveSha256: assertLowerHex64(record.archiveSha256, `${label}.archiveSha256`),
    archiveBytes: assertPositiveSafeInt(record.archiveBytes, `${label}.archiveBytes`),
    spdx: assertNonEmptyString(record.spdx, `${label}.spdx`),
    ...(record.selectedFrom === undefined
      ? {}
      : { selectedFrom: assertNonEmptyString(record.selectedFrom, `${label}.selectedFrom`) }),
    licenses: parseLicenses(record.licenses, `${label}.licenses`),
    ...(record.credits === undefined
      ? {}
      : { credits: parseCredits(record.credits, `${label}.credits`) }),
    targets: record.targets.map((target, index) =>
      parseTarget(target, `${label}.targets[${index}]`),
    ),
    dependencies: parseDependencies(record.dependencies, `${label}.dependencies`),
    patches: parseFiles(record.patches, `${label}.patches`),
  }
}

export function readStaticLibraryLock(repoRoot: string): StaticLibraryLock {
  const raw = parseStrictJson(readFileSync(resolve(repoRoot, STATIC_LIBS_LOCK_PATH), "utf8"))
  const record = assertPlainObject(raw, STATIC_LIBS_LOCK_PATH, ["schemaVersion", "upstream"])
  assert.equal(record.schemaVersion, 1, `${STATIC_LIBS_LOCK_PATH} schemaVersion must be 1`)
  const upstream = assertPlainObject(
    record.upstream,
    `${STATIC_LIBS_LOCK_PATH} upstream`,
    Object.values(STATIC_LIBRARY),
  )
  const pins = {} as Record<StaticLibrary, StaticLibraryPin>
  for (const library of Object.values(STATIC_LIBRARY)) {
    pins[library] = parsePin(library, upstream[library])
  }
  return pins
}

/** Dependencies before dependents, each library once; throws on a cycle. */
export function staticLibraryClosure(
  lock: StaticLibraryLock,
  roots: readonly StaticLibrary[],
): readonly StaticLibrary[] {
  const ordered: StaticLibrary[] = []
  const visiting = new Set<StaticLibrary>()
  const visit = (library: StaticLibrary): void => {
    if (ordered.includes(library)) return
    assert.ok(!visiting.has(library), `Static library dependency cycle through ${library}`)
    visiting.add(library)
    for (const dependency of lock[library].dependencies) visit(dependency)
    visiting.delete(library)
    ordered.push(library)
  }
  for (const root of roots) visit(root)
  return ordered
}

export function staticLibraryDirectory(library: StaticLibrary): string {
  return `${STATIC_LIBS_PACKAGE_DIR}/libraries/${library}`
}

/**
 * File name of a tracked license copy: the upstream path with its directories joined by `-`, so
 * texts that share a base name in different upstream directories (FreeType's per-driver READMEs)
 * stay distinct.
 */
function licenseFileName(license: StaticLibraryFile): string {
  return license.path.replaceAll("/", "-")
}

/** Tracked copy of an upstream license text, checked against the extracted archive. */
export function trackedLicensePath(library: StaticLibrary, license: StaticLibraryFile): string {
  return `${staticLibraryDirectory(library)}/licenses/${licenseFileName(license)}`
}

/** Where a library tracks the upstream files it compiles and their notices. */
export function staticLibraryUpstream(repoRoot: string, library: StaticLibrary): CompiledUpstream {
  return {
    name: library,
    directory: resolve(repoRoot, staticLibraryDirectory(library)),
    recordCommand: `bun ${STATIC_LIBS_PACKAGE_DIR}/scripts/cli.ts record ${library}`,
  }
}

interface StaticLibraryInputs {
  readonly files: readonly string[]
  readonly trees: readonly string[]
}

/** Static-library recipe inputs a family links: the lock, the driver and each library tree. */
export function staticLibrarySourceInputs(family: CanonicalFamily): StaticLibraryInputs {
  return staticLibraryInputs(FAMILY_STATIC_LIBRARIES[family] ?? [])
}

/** The same for a full closure of libraries. */
export function staticLibraryInputs(libraries: readonly StaticLibrary[]): StaticLibraryInputs {
  if (libraries.length === 0) return { files: [], trees: [] }
  return {
    files: [STATIC_LIBS_LOCK_PATH].concat(STATIC_LIBS_DRIVER_FILES),
    trees: STATIC_LIBS_DRIVER_TREES.concat(libraries.map(staticLibraryDirectory)),
  }
}

export function familyStaticLibraries(
  lock: StaticLibraryLock,
  family: CanonicalFamily,
): readonly StaticLibrary[] {
  return staticLibraryClosure(lock, FAMILY_STATIC_LIBRARIES[family] ?? [])
}

export function familyUsesStaticLibraries(family: CanonicalFamily): boolean {
  return (FAMILY_STATIC_LIBRARIES[family] ?? []).length > 0
}

export function staticLibraryPublicLicenseFilename(
  family: CanonicalFamily,
  library: StaticLibrary,
  license: StaticLibraryFile,
): string {
  return `${family}-license-${library}-${licenseFileName(license)}.txt`
}

function verifiedLicenseText(repoRoot: string, library: StaticLibrary, license: StaticLibraryFile) {
  const path = trackedLicensePath(library, license)
  const bytes = readFileSync(resolve(repoRoot, path))
  const digest = createHash("sha256").update(bytes).digest("hex")
  assert.equal(digest, license.sha256, `${path} does not match its pinned SHA-256`)
  return bytes.toString("utf8")
}

/** Third-party notice blocks for a family's static libraries, from the verified license copies. */
export function staticLibraryNotices(repoRoot: string, family: CanonicalFamily): readonly string[] {
  return noticesForLibraries(repoRoot, FAMILY_STATIC_LIBRARIES[family] ?? [])
}

export function noticesForLibraries(
  repoRoot: string,
  libraries: readonly StaticLibrary[],
): readonly string[] {
  if (libraries.length === 0) return []
  const lock = readStaticLibraryLock(repoRoot)
  return libraries.map((library) => {
    const pin = lock[library]
    const spdx = pin.selectedFrom ? `${pin.spdx} (selected from ${pin.selectedFrom})` : pin.spdx
    const meta = [
      `Source: ${pin.archive}`,
      `Archive SHA-256: ${pin.archiveSha256}`,
      `SPDX: ${spdx}`,
    ]
    if (library === STATIC_LIBRARY.LIBTIFF) {
      meta.push(
        "This product includes software developed by the University of California, Berkeley.",
      )
    }
    const texts = pin.licenses
      .map((license) => {
        const text = verifiedLicenseText(repoRoot, library, license)
        return license.url === undefined
          ? text
          : `Includes code covered by ${license.url}\n\n${text}`
      })
      .concat(compiledSourceNotices(staticLibraryUpstream(repoRoot, library)))
    return `## ${pin.name} ${pin.version}\n\n${meta.join("\n")}\n\n${texts.join("\n")}\n`
  })
}
