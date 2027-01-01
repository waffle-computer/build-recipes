import {
  assertLowerHex40,
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  assertPositiveSafeInt,
  parseStrictJson,
} from "./json-strict.ts"
import {
  SDK_LOCK_CONSTANTS,
  expectedRelayReleaseTag,
  expectedRuntimeTarballUrl,
} from "./sdk-lock.ts"

export const RELEASE_SCHEMA_VERSION = "waffle-program-release/7" as const
export const SOURCE_RECEIPT_SCHEMA = "waffle-corresponding-source/1" as const
export const CATALOG_MAX_BYTES = 16 * 1024 * 1024
export const REGISTRY_ORIGIN = "https://packages.waffleos.dev"
export const REGISTRY_RELEASE_PREFIX = `${REGISTRY_ORIGIN}/v1/program-releases/`

export const FAMILY = {
  AWK: "awk",
  BASH: "bash",
  BINUTILS: "binutils",
  BLENDER: "blender",
  BTOP: "btop",
  COREUTILS: "coreutils",
  DASH: "dash",
  DIFFUTILS: "diffutils",
  FASTFETCH: "fastfetch",
  FILE: "file",
  FINDUTILS: "findutils",
  GIT_WASI: "git-wasi",
  GREP: "grep",
  GZIP: "gzip",
  HOSTCTL: "hostctl",
  INIT: "init",
  JQ: "jq",
  LESS: "less",
  LIBARCHIVE: "libarchive",
  MAKE: "make",
  PATCH: "patch",
  PYTHON: "python",
  RIPGREP: "ripgrep",
  SED: "sed",
  SQLITE3: "sqlite3",
  TAR: "tar",
  TREE: "tree",
  UTIL_LINUX: "util-linux",
  XAN: "xan",
  YQ: "yq",
} as const

export type KnownFamily = (typeof FAMILY)[keyof typeof FAMILY]

export const CANONICAL_FAMILIES = [
  FAMILY.AWK,
  FAMILY.BASH,
  FAMILY.BINUTILS,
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
  FAMILY.HOSTCTL,
  FAMILY.INIT,
  FAMILY.JQ,
  FAMILY.LESS,
  FAMILY.LIBARCHIVE,
  FAMILY.MAKE,
  FAMILY.PATCH,
  FAMILY.PYTHON,
  FAMILY.RIPGREP,
  FAMILY.SED,
  FAMILY.SQLITE3,
  FAMILY.TAR,
  FAMILY.TREE,
  FAMILY.UTIL_LINUX,
  FAMILY.XAN,
  FAMILY.YQ,
] as const

export type CanonicalFamily = (typeof CANONICAL_FAMILIES)[number]

const releaseFamilies = Object.values(FAMILY)
releaseFamilies.sort()

/** Every family a release catalog accepts, in canonical alphabetical order. */
export const RELEASE_FAMILIES: readonly KnownFamily[] = releaseFamilies

export const BLENDER_PROGRAM_ID = FAMILY.BLENDER
export const BLENDER_LINKED_ROUTE_ID = "blender-upstream-cxx"
export const BTOP_PROGRAM_ID = FAMILY.BTOP
export const GIT_PROGRAM_ID = "git"
export const DIFFUTILS_PROGRAM_IDS = ["diff", "cmp", "diff3", "sdiff"] as const
/** They start `diff` with `fork`. */
export const DIFFUTILS_FORK_PROGRAM_IDS = ["diff3", "sdiff"] as const
export const DASH_PROGRAM_ID = "dash"
export const BASH_PROGRAM_ID = "bash"
export const FINDUTILS_PROGRAM_IDS = ["find", "xargs"] as const
export const HOSTCTL_PROGRAM_ID = "hostctl"
export const INIT_PROGRAM_ID = "init"
export const STRINGS_PROGRAM_ID = "strings"

export const CANONICAL_PROGRAMS: Readonly<Record<CanonicalFamily, readonly string[]>> = {
  awk: ["awk"],
  [FAMILY.BASH]: [BASH_PROGRAM_ID],
  [FAMILY.BINUTILS]: [STRINGS_PROGRAM_ID],
  [FAMILY.BTOP]: [BTOP_PROGRAM_ID],
  coreutils: [
    "b2sum",
    "base64",
    "basename",
    "cat",
    "cksum",
    "clear",
    "comm",
    "cp",
    "cut",
    "date",
    "dd",
    "dirname",
    "echo",
    "env",
    "head",
    "ln",
    "ls",
    "md5sum",
    "mkdir",
    "mv",
    "nl",
    "nproc",
    "od",
    "paste",
    "readlink",
    "realpath",
    "rm",
    "rmdir",
    "seq",
    "sha1sum",
    "sha224sum",
    "sha256sum",
    "sha384sum",
    "sha512sum",
    "sleep",
    "sort",
    "sum",
    "tac",
    "tail",
    "tee",
    "touch",
    "tr",
    "truncate",
    "uniq",
    "wc",
    "which",
  ],
  [FAMILY.DASH]: [DASH_PROGRAM_ID],
  diffutils: DIFFUTILS_PROGRAM_IDS.toSorted(),
  [FAMILY.FASTFETCH]: [FAMILY.FASTFETCH],
  [FAMILY.FILE]: [FAMILY.FILE],
  [FAMILY.FINDUTILS]: FINDUTILS_PROGRAM_IDS,
  [FAMILY.GIT_WASI]: [GIT_PROGRAM_ID],
  grep: ["grep"],
  [FAMILY.GZIP]: [FAMILY.GZIP],
  [FAMILY.HOSTCTL]: [HOSTCTL_PROGRAM_ID],
  [FAMILY.INIT]: [INIT_PROGRAM_ID],
  jq: ["jq"],
  [FAMILY.LESS]: [FAMILY.LESS, "lessecho"],
  [FAMILY.LIBARCHIVE]: ["unzip"],
  [FAMILY.MAKE]: [FAMILY.MAKE],
  [FAMILY.PATCH]: [FAMILY.PATCH],
  python: ["python"],
  ripgrep: ["rg", "rg-threads"],
  sed: ["sed"],
  [FAMILY.SQLITE3]: [FAMILY.SQLITE3],
  tar: ["tar"],
  [FAMILY.TREE]: [FAMILY.TREE],
  [FAMILY.UTIL_LINUX]: ["column", "rev"],
  [FAMILY.XAN]: [FAMILY.XAN],
  [FAMILY.YQ]: [FAMILY.YQ],
} as const

export const CANONICAL_PROGRAM_COUNT = 81

export const RELEASE_PROGRAMS: Readonly<Record<KnownFamily, readonly string[]>> = {
  ...CANONICAL_PROGRAMS,
  [FAMILY.BLENDER]: [BLENDER_PROGRAM_ID],
} as const

export const GUEST_CRATES = ["program-support"] as const
export type GuestCrate = (typeof GUEST_CRATES)[number]

export const BROWSER_ENGINE = {
  CHROMIUM: "chromium",
  FIREFOX: "firefox",
  WEBKIT: "webkit",
} as const

export const BROWSER_ENGINES = [
  BROWSER_ENGINE.CHROMIUM,
  BROWSER_ENGINE.FIREFOX,
  BROWSER_ENGINE.WEBKIT,
] as const
export type BrowserEngine = (typeof BROWSER_ENGINES)[number]

/** Sets of families a release can be installed by. */
export const FAMILY_GROUP = {
  /** Permissive licenses only, which the license gate enforces. */
  BASE: "base",
  /** What a person and an ordinary script expect of a Unix shell, under any license. */
  SHELL: "shell",
} as const
export type FamilyGroup = (typeof FAMILY_GROUP)[keyof typeof FAMILY_GROUP]

const { BASE, SHELL } = FAMILY_GROUP

/** The groups each family belongs to, if any. Only a family in every release can be in one. */
export const FAMILY_GROUPS: Readonly<Record<CanonicalFamily, readonly FamilyGroup[]>> = {
  [FAMILY.AWK]: [SHELL],
  [FAMILY.BASH]: [SHELL],
  [FAMILY.BINUTILS]: [],
  [FAMILY.BTOP]: [],
  [FAMILY.COREUTILS]: [BASE, SHELL],
  // The system's /bin/sh, which configure, system(), popen() and every #!/bin/sh script start.
  [FAMILY.DASH]: [SHELL],
  [FAMILY.DIFFUTILS]: [SHELL],
  [FAMILY.FASTFETCH]: [],
  [FAMILY.FILE]: [],
  [FAMILY.FINDUTILS]: [SHELL],
  [FAMILY.GIT_WASI]: [],
  [FAMILY.GREP]: [SHELL],
  [FAMILY.GZIP]: [SHELL],
  [FAMILY.HOSTCTL]: [],
  [FAMILY.INIT]: [],
  [FAMILY.JQ]: [],
  [FAMILY.LESS]: [SHELL],
  [FAMILY.LIBARCHIVE]: [SHELL],
  [FAMILY.MAKE]: [],
  [FAMILY.PATCH]: [SHELL],
  [FAMILY.PYTHON]: [],
  [FAMILY.RIPGREP]: [BASE],
  [FAMILY.SED]: [SHELL],
  [FAMILY.SQLITE3]: [],
  [FAMILY.TAR]: [SHELL],
  [FAMILY.TREE]: [],
  [FAMILY.UTIL_LINUX]: [SHELL],
  [FAMILY.XAN]: [],
  [FAMILY.YQ]: [],
}

function familiesInGroup(group: FamilyGroup): readonly CanonicalFamily[] {
  return CANONICAL_FAMILIES.filter((family) => FAMILY_GROUPS[family].includes(group))
}

export const BASE_FAMILIES = familiesInGroup(BASE)
export const SHELL_FAMILIES = familiesInGroup(SHELL)
export const COPYLEFT_OPT_IN_FAMILIES = [
  FAMILY.BASH,
  FAMILY.BINUTILS,
  FAMILY.BLENDER,
  FAMILY.DASH,
  FAMILY.DIFFUTILS,
  FAMILY.FINDUTILS,
  FAMILY.GIT_WASI,
  FAMILY.GREP,
  FAMILY.GZIP,
  FAMILY.LESS,
  FAMILY.MAKE,
  FAMILY.PATCH,
  FAMILY.SED,
  FAMILY.TREE,
  FAMILY.UTIL_LINUX,
  // Its crate `namedlock` is under the GPL.
  FAMILY.XAN,
  FAMILY.YQ,
] as const

/** Families that `cargo waffle` of the locked runtime compiles, together with the standard library. */
const RUST_SDK_FAMILIES: ReadonlySet<KnownFamily> = new Set([FAMILY.XAN])

export function usesRustSdk(family: KnownFamily): boolean {
  return RUST_SDK_FAMILIES.has(family)
}

/** What the SDK builds the standard library from. Its patches are in the archive of the runtime. */
export const RUST_SDK_LIBRARY = {
  version: "nightly-2026-09-15",
  commit: "574ff7d98bd6d037e5236a8453029173b32631fd",
  archive: {
    label: "rust-src nightly-2026-09-15",
    url: "https://static.rust-lang.org/dist/2026-09-15/rust-src-nightly.tar.xz",
    sha256: "dee5c574fab79b4b45aa24f7260613977d820e62013a7923647c066c10bdaec5",
    bytes: 5_927_464,
  },
} as const

export const WASI_TARGETS = {
  wasip1: "wasm32-wasip1",
  wasip1Threads: "wasm32-wasip1-threads",
} as const

export type WasiTargetName = (typeof WASI_TARGETS)[keyof typeof WASI_TARGETS]

export const CONTINUATION_FORK = "continuation"
export const ORDINARY_PROFILE = "ordinary"
export const ORDINARY_CONTINUATION_PROGRAM_IDS: ReadonlySet<string> = new Set([
  DASH_PROGRAM_ID,
  BASH_PROGRAM_ID,
  FAMILY.FILE,
  INIT_PROGRAM_ID,
  ...DIFFUTILS_FORK_PROGRAM_IDS,
  ...FINDUTILS_PROGRAM_IDS,
])
export const THREADED_PROGRAM_IDS: ReadonlySet<string> = new Set([
  BLENDER_PROGRAM_ID,
  BTOP_PROGRAM_ID,
  "dd",
  GIT_PROGRAM_ID,
  "rg-threads",
  FAMILY.XAN,
])
export const REQUIRED_SYMBOL_PROGRAM_IDS: ReadonlySet<string> = new Set(["echo"])

export function requiredTargetsForFamily(family: KnownFamily): readonly WasiTargetName[] {
  const targets: WasiTargetName[] = []
  let needsOrdinary = false
  let needsThreads = false
  for (const programId of RELEASE_PROGRAMS[family]) {
    if (THREADED_PROGRAM_IDS.has(programId)) needsThreads = true
    else needsOrdinary = true
  }
  if (needsOrdinary) targets.push(WASI_TARGETS.wasip1)
  if (needsThreads) targets.push(WASI_TARGETS.wasip1Threads)
  return targets
}

export const BLENDER_RESOURCES_PAYLOAD = "resources"
export const BLENDER_RESOURCES_MOUNT_PATH = "/usr/share/blender/5.2"
export const BLENDER_CONTRACT = {
  programId: BLENDER_PROGRAM_ID,
  installPath: "/usr/bin/blender",
  resourcesMountPath: BLENDER_RESOURCES_MOUNT_PATH,
} as const

export const PYTHON_CONTRACT = {
  programId: "python",
  installPath: "/usr/bin/python",
  aliases: ["/usr/bin/python3", "/bin/python3"],
} as const

export const PAYLOAD_ARCHIVE_EXTENSION = ".tgz"
export const BTOP_HOME_DEFAULTS_PAYLOAD = "home-defaults"
const BTOP_HOME_DEFAULTS = { name: BTOP_HOME_DEFAULTS_PAYLOAD, mountPath: "/etc/skel" } as const
export const STOCK_CONFIGS = {
  [FAMILY.BTOP]: {
    source: "config/btop.conf",
    member: ".config/btop/btop.conf",
    sha256: "f7d0cb94999eeda3b9dda0775b1740d1462ec3d472948dfcb9ccaf1fa65a06eb",
    bytes: 88,
    tarBytes: 2048,
  },
  [FAMILY.FASTFETCH]: {
    source: "config/config.jsonc",
    member: "config.jsonc",
    sha256: "fa5c0c70bbe0b4a1ccafc08e7ca993757efc2c8968e79c4968808578b8ad2e4b",
    bytes: 6112,
    tarBytes: 7680,
  },
} as const
export type ConfigFamily = keyof typeof STOCK_CONFIGS

export function isConfigFamily(family: KnownFamily): family is ConfigFamily {
  return Object.hasOwn(STOCK_CONFIGS, family)
}

const FASTFETCH_CONFIG = { name: "config", mountPath: "/etc/xdg/fastfetch" } as const
export const FILE_MAGIC = { name: "magic", mountPath: "/usr/share/misc" } as const
export const PYTHON_STDLIB_PAYLOAD = "stdlib"

export type ReleasePayloadSpec = {
  readonly name: string
  readonly mountPath: string
}

export type ReleasePayloadRequirement = {
  readonly family: KnownFamily
  readonly payload: string
}

/** Payload archives each family publishes; any family may declare them. */
export const FAMILY_PAYLOADS: Readonly<Record<KnownFamily, readonly ReleasePayloadSpec[]>> = {
  awk: [],
  [FAMILY.BASH]: [],
  [FAMILY.BINUTILS]: [],
  [FAMILY.BLENDER]: [{ name: BLENDER_RESOURCES_PAYLOAD, mountPath: BLENDER_RESOURCES_MOUNT_PATH }],
  [FAMILY.BTOP]: [BTOP_HOME_DEFAULTS],
  coreutils: [],
  [FAMILY.DASH]: [],
  diffutils: [],
  [FAMILY.FASTFETCH]: [FASTFETCH_CONFIG],
  [FAMILY.FILE]: [FILE_MAGIC],
  findutils: [],
  [FAMILY.GIT_WASI]: [],
  grep: [],
  [FAMILY.GZIP]: [],
  [FAMILY.HOSTCTL]: [],
  [FAMILY.INIT]: [],
  jq: [],
  [FAMILY.LESS]: [],
  [FAMILY.LIBARCHIVE]: [],
  [FAMILY.MAKE]: [],
  [FAMILY.PATCH]: [],
  [FAMILY.PYTHON]: [{ name: PYTHON_STDLIB_PAYLOAD, mountPath: "/" }],
  ripgrep: [],
  sed: [],
  [FAMILY.SQLITE3]: [],
  tar: [],
  [FAMILY.TREE]: [],
  [FAMILY.UTIL_LINUX]: [],
  [FAMILY.XAN]: [],
  [FAMILY.YQ]: [],
}

/** Payloads a family needs from other families before its programs can run. */
export const FAMILY_PAYLOAD_REQUIRES: Readonly<
  Record<KnownFamily, readonly ReleasePayloadRequirement[]>
> = {
  awk: [],
  [FAMILY.BASH]: [],
  [FAMILY.BINUTILS]: [],
  [FAMILY.BLENDER]: [{ family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD }],
  [FAMILY.BTOP]: [],
  coreutils: [],
  [FAMILY.DASH]: [],
  diffutils: [],
  [FAMILY.FASTFETCH]: [],
  [FAMILY.FILE]: [],
  findutils: [],
  [FAMILY.GIT_WASI]: [],
  grep: [],
  [FAMILY.GZIP]: [],
  [FAMILY.HOSTCTL]: [],
  [FAMILY.INIT]: [],
  jq: [],
  [FAMILY.LESS]: [],
  [FAMILY.LIBARCHIVE]: [],
  [FAMILY.MAKE]: [],
  [FAMILY.PATCH]: [],
  [FAMILY.PYTHON]: [],
  ripgrep: [],
  sed: [],
  [FAMILY.SQLITE3]: [],
  tar: [],
  [FAMILY.TREE]: [],
  [FAMILY.UTIL_LINUX]: [],
  [FAMILY.XAN]: [],
  [FAMILY.YQ]: [],
}

/**
 * Expand a family list with every provider family transitively named in `requires`, returned in
 * canonical `RELEASE_FAMILIES` order.
 */
export function expandRequiredProviderFamilies(
  families: readonly KnownFamily[],
  requiresByFamily: Readonly<
    Partial<Record<KnownFamily, readonly ReleasePayloadRequirement[]>>
  > = FAMILY_PAYLOAD_REQUIRES,
): KnownFamily[] {
  const closed = new Set<KnownFamily>(families)
  const queue: KnownFamily[] = Array.from(closed)
  while (queue.length > 0) {
    const family = queue.pop()!
    for (const requirement of requiresByFamily[family] ?? []) {
      if (closed.has(requirement.family)) continue
      closed.add(requirement.family)
      queue.push(requirement.family)
    }
  }
  return RELEASE_FAMILIES.filter((family) => closed.has(family))
}

export function payloadFilename(family: string, payload: string): string {
  return `${family}-${payload}${PAYLOAD_ARCHIVE_EXTENSION}`
}

export const MEDIA_TYPES = {
  wasm: "application/wasm",
  gzip: "application/gzip",
  brotli: "application/octet-stream",
  json: "application/json",
  text: "text/plain; charset=utf-8",
} as const

export type ReleaseMediaType = (typeof MEDIA_TYPES)[keyof typeof MEDIA_TYPES]

export const LICENSE_POLICY = {
  permissive: "permissive",
  copyleft: "copyleft",
} as const

export type LicenseCategory = (typeof LICENSE_POLICY)[keyof typeof LICENSE_POLICY]

export const RELEASE_OPERATIONS = {
  dryRun: "dry-run",
  publish: "publish",
} as const

export const TAG_STATES = {
  cleanAnnotated: "clean-annotated",
  untagged: "untagged",
} as const

const RELEASE_FAMILY_SET: ReadonlySet<string> = new Set(RELEASE_FAMILIES)
const CANONICAL_FAMILY_SET: ReadonlySet<string> = new Set(CANONICAL_FAMILIES)
const BASE_FAMILY_SET: ReadonlySet<string> = new Set(BASE_FAMILIES)
const COPYLEFT_OPT_IN_SET: ReadonlySet<string> = new Set(COPYLEFT_OPT_IN_FAMILIES)
const TARGET_SET: ReadonlySet<string> = new Set(Object.values(WASI_TARGETS))
const ALLOWED_MEDIA_TYPE_SET: ReadonlySet<string> = new Set(Object.values(MEDIA_TYPES))

const PROGRAM_ID_PATTERN = /^[a-z0-9][a-z0-9._+-]*$/
const SAFE_FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/
const RELEASE_TAG_PATTERN = /^programs-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const EXACT_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const INSTALL_PATH_PATTERN = /^\/(?:(?:usr\/)?s?bin|usr\/libexec)\/[A-Za-z0-9._+-]+$/
const SOURCE_ARCHIVE_PATTERN = /^([a-z0-9-]+)-source-([0-9a-f]{64})\.tar\.gz$/
const FAMILY_NOTICES_PATTERN = /^([a-z0-9-]+)-NOTICES\.txt$/
const FAMILY_LICENSE_TEXT_PATTERN = /^([a-z0-9-]+?)-license-[A-Za-z0-9._+-]+\.txt$/
const FAMILY_EVIDENCE_JSON_PATTERN = /^([a-z0-9-]+)-(?:spdx|evidence|build)\.json$/
const PAYLOAD_ARCHIVE_PATTERN = /^[a-z0-9-]+\.tgz$/
const PAYLOAD_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const PROGRAM_DERIVATION_PATTERN = /^([a-z0-9][a-z0-9._+-]*)-program\.json$/
const PROGRAM_SYMBOLS_PATTERN = /^([a-z0-9][a-z0-9._+-]*)-symbols\.json$/

const RESERVED_TOP_LEVEL_OBJECTS = [
  "SHA256SUMS",
  "SOURCE-SHA256SUMS",
  "program-release.json",
  "catalog.json",
] as const

export type ReleaseFile = {
  readonly filename: string
  readonly bytes: number
  readonly sha256: string
  readonly mediaType: ReleaseMediaType
}

export type ReleaseArtifact = ReleaseFile & {
  readonly path: string
}

/** A program or a file of its copies, as raw Wasm and compressed. */
export type ReleaseWasmFile = {
  readonly wasm: string
  readonly gzip: string
  readonly brotli: string
}

export type ReleaseProgram = {
  readonly id: string
  readonly target: WasiTargetName
  readonly path: string
  readonly aliases: readonly string[]
  readonly wasm: string
  readonly gzip: string
  readonly brotli: string
  /**
   * Copies of the functions that a process goes on in after `fork`, the usual ones first. Empty when
   * the program has them inside or never forks. A page gets their addresses in `prepared.copies`.
   */
  readonly copies: readonly ReleaseWasmFile[]
  readonly derivation: string
  readonly prepared: Readonly<Record<string, unknown>>
  readonly symbols?: string
}

export type SourceReceipt = {
  readonly schema: typeof SOURCE_RECEIPT_SCHEMA
  readonly filename: string
  readonly bytes: number
  readonly sha256: string
  readonly manifestSha256: string
  readonly sourceCommit: string
  readonly sourceTree: string
}

export type ReleasePayloadDescriptor = {
  readonly compressedBytes: number
  readonly compressedSha256: string
  readonly tarBytes: number
  readonly payloadCount: number
  readonly payloadBytes: number
}

export type ReleasePayload = ReleasePayloadSpec & {
  readonly filename: string
  readonly descriptor: ReleasePayloadDescriptor
}

export type FamilyLicenseClassification = {
  readonly family: KnownFamily
  readonly category: LicenseCategory
  readonly expression: string
}

export type ReleaseFamily = {
  readonly name: KnownFamily
  readonly sourceDirectory: string
  readonly sourceTree: string
  readonly waffleHostInterface: number
  readonly programs: readonly ReleaseProgram[]
  readonly artifacts: readonly ReleaseArtifact[]
  readonly spdx: Readonly<Record<string, unknown>>
  readonly correspondingSource: SourceReceipt
  readonly payloads: readonly ReleasePayload[]
  readonly requires: readonly ReleasePayloadRequirement[]
}

export type ReleaseRuntime = {
  readonly name: typeof SDK_LOCK_CONSTANTS.runtimePackageName
  readonly version: string
  readonly url: string
  readonly bytes: number
  readonly sha256: string
  readonly waffleHostInterface: number
  readonly commit: string
}

export type ReleaseWafflify = {
  readonly target: typeof SDK_LOCK_CONSTANTS.wafflifyTarget
  readonly tag: string
  readonly archive: ReleaseFile
  readonly revision: number
  readonly interruptRevision: number
}

export type ProgramReleaseCatalog = {
  readonly schema: typeof RELEASE_SCHEMA_VERSION
  readonly operation: string
  readonly tag: string
  readonly version: string
  readonly sourceCommit: string
  readonly dirty: boolean
  readonly tagState: string
  readonly assetBase: string
  readonly runtime: ReleaseRuntime
  readonly wafflify: ReleaseWafflify
  readonly licenseGate: Readonly<Record<string, unknown>>
  /** Both groups are whole in every catalog, also in a dry run that has only some of `families`. */
  readonly baseFamilies: readonly CanonicalFamily[]
  readonly shellFamilies: readonly CanonicalFamily[]
  readonly families: readonly ReleaseFamily[]
}

const FILE_KEYS = ["filename", "bytes", "sha256", "mediaType"] as const
const ARTIFACT_KEYS = [...FILE_KEYS, "path"] as const
const PROGRAM_KEYS = [
  "id",
  "target",
  "path",
  "aliases",
  "wasm",
  "gzip",
  "brotli",
  "copies",
  "derivation",
  "prepared",
  "symbols",
] as const
const WASM_FILE_KEYS = ["wasm", "gzip", "brotli"] as const
const SOURCE_RECEIPT_KEYS = [
  "schema",
  "filename",
  "bytes",
  "sha256",
  "manifestSha256",
  "sourceCommit",
  "sourceTree",
] as const
const PAYLOAD_KEYS = ["name", "filename", "mountPath", "descriptor"] as const
const PAYLOAD_REQUIREMENT_KEYS = ["family", "payload"] as const
const PAYLOAD_DESCRIPTOR_KEYS = [
  "compressedBytes",
  "compressedSha256",
  "tarBytes",
  "payloadCount",
  "payloadBytes",
] as const
const FAMILY_KEYS = [
  "name",
  "sourceDirectory",
  "sourceTree",
  "waffleHostInterface",
  "programs",
  "artifacts",
  "spdx",
  "correspondingSource",
  "payloads",
  "requires",
] as const
const RUNTIME_KEYS = [
  "name",
  "version",
  "url",
  "bytes",
  "sha256",
  "waffleHostInterface",
  "commit",
] as const
const WAFFLIFY_KEYS = ["target", "tag", "archive", "revision", "interruptRevision"] as const
const RELEASE_KEYS = [
  "schema",
  "operation",
  "tag",
  "version",
  "sourceCommit",
  "dirty",
  "tagState",
  "assetBase",
  "runtime",
  "wafflify",
  "licenseGate",
  "baseFamilies",
  "shellFamilies",
  "families",
] as const

export function assertProgramId(value: unknown, label: string): string {
  const id = assertNonEmptyString(value, label)
  if (!PROGRAM_ID_PATTERN.test(id) || id.includes("..")) {
    throw new Error(`${label} is not a valid program ID: "${id}"`)
  }
  return id
}

export function assertSafeBasename(value: unknown, label: string): string {
  const filename = assertNonEmptyString(value, label)
  if (
    !SAFE_FILENAME_PATTERN.test(filename) ||
    filename.includes("..") ||
    filename.includes("/") ||
    filename.includes("\\")
  ) {
    throw new Error(`${label} is not a safe basename: "${filename}"`)
  }
  return filename
}

export function assertSafeRelativePath(value: unknown, label: string): string {
  const rel = assertNonEmptyString(value, label)
  if (rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) {
    throw new Error(`${label} must be a relative POSIX path: "${rel}"`)
  }
  const segments = rel.split("/")
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`${label} contains an unsafe path segment: "${rel}"`)
    }
  }
  return rel
}

export function assertInstallPath(value: unknown, label: string): string {
  const installPath = assertNonEmptyString(value, label)
  if (!INSTALL_PATH_PATTERN.test(installPath) || installPath.includes("..")) {
    throw new Error(
      `${label} must be an absolute /bin, /sbin, /usr/bin, /usr/sbin, or /usr/libexec path: "${installPath}"`,
    )
  }
  const leaf = installPath.slice(installPath.lastIndexOf("/") + 1)
  if (leaf === "." || leaf === "..") {
    throw new Error(`${label} cannot end with a dot segment: "${installPath}"`)
  }
  return installPath
}

export function expectedMediaTypeForFilename(filename: string): ReleaseMediaType | null {
  if (filename.endsWith(".wasm")) return MEDIA_TYPES.wasm
  if (filename.endsWith(".wasm.gz") || PAYLOAD_ARCHIVE_PATTERN.test(filename)) {
    return MEDIA_TYPES.gzip
  }
  if (SOURCE_ARCHIVE_PATTERN.test(filename)) return MEDIA_TYPES.gzip
  if (filename.endsWith(".wasm.br")) return MEDIA_TYPES.brotli
  if (
    filename === "program-release.json" ||
    filename === "catalog.json" ||
    PROGRAM_DERIVATION_PATTERN.test(filename) ||
    PROGRAM_SYMBOLS_PATTERN.test(filename) ||
    FAMILY_EVIDENCE_JSON_PATTERN.test(filename)
  ) {
    return MEDIA_TYPES.json
  }
  if (
    FAMILY_NOTICES_PATTERN.test(filename) ||
    FAMILY_LICENSE_TEXT_PATTERN.test(filename) ||
    filename === "SHA256SUMS" ||
    filename === "SOURCE-SHA256SUMS"
  ) {
    return MEDIA_TYPES.text
  }
  return null
}

export function expectedAssetBase(tag: string): string {
  const match = RELEASE_TAG_PATTERN.exec(tag)
  if (!match) throw new Error(`Release tag must match programs-vX.Y.Z, got "${tag}"`)
  return `${REGISTRY_RELEASE_PREFIX}${tag}/`
}

function assertFamilyGroup(
  value: unknown,
  label: string,
  expected: readonly CanonicalFamily[],
): void {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  const isExpected =
    value.length === expected.length && expected.every((family, index) => value[index] === family)
  if (isExpected) return
  throw new Error(`${label} must be exactly ${expected.join(", ")}, got ${value.join(", ")}`)
}

/** Refuses a catalog of another version, before anything else of it is read. */
export function assertReleaseSchemaVersion(catalog: unknown): void {
  const { schema } = Object(catalog) as { readonly schema?: unknown }
  if (schema === RELEASE_SCHEMA_VERSION) return
  throw new Error(
    `Unsupported release catalog version "${String(schema)}", this reader takes only "${RELEASE_SCHEMA_VERSION}"`,
  )
}

/** Both groups must name exactly the families that `FAMILY_GROUPS` puts in them. */
export function assertFamilyGroups(catalog: {
  readonly baseFamilies?: unknown
  readonly shellFamilies?: unknown
}): void {
  assertFamilyGroup(catalog.baseFamilies, "baseFamilies", BASE_FAMILIES)
  assertFamilyGroup(catalog.shellFamilies, "shellFamilies", SHELL_FAMILIES)
}

export function validateBaseLicensePolicy(
  classifications: readonly FamilyLicenseClassification[],
): void {
  const seen = new Set<string>()
  for (const entry of classifications) {
    if (seen.has(entry.family)) throw new Error(`Duplicate license entry for "${entry.family}"`)
    seen.add(entry.family)
    if (entry.category === LICENSE_POLICY.permissive) continue
    if (BASE_FAMILY_SET.has(entry.family)) {
      throw new Error(
        `Base family "${entry.family}" cannot carry copyleft license "${entry.expression}"`,
      )
    }
    if (!COPYLEFT_OPT_IN_SET.has(entry.family)) {
      throw new Error(
        `Family "${entry.family}" is not an approved copyleft opt-in ("${entry.expression}")`,
      )
    }
  }
}

function parseReleaseFile(value: unknown, label: string, enforceRole: boolean): ReleaseFile {
  const record = assertPlainObject(value, label, FILE_KEYS)
  const filename = assertSafeBasename(record.filename, `${label}.filename`)
  const mediaType = assertNonEmptyString(record.mediaType, `${label}.mediaType`)
  if (!ALLOWED_MEDIA_TYPE_SET.has(mediaType)) {
    throw new Error(`${label}.mediaType is not allowed: "${mediaType}"`)
  }
  if (enforceRole) {
    const expected = expectedMediaTypeForFilename(filename)
    if (expected === null) {
      throw new Error(`${label}.filename does not match any allowed public role: "${filename}"`)
    }
    if (expected !== mediaType) {
      throw new Error(
        `${label}.mediaType for "${filename}" must be "${expected}", got "${mediaType}"`,
      )
    }
  }
  return {
    filename,
    bytes: assertPositiveSafeInt(record.bytes, `${label}.bytes`),
    sha256: assertLowerHex64(record.sha256, `${label}.sha256`),
    mediaType: mediaType as ReleaseMediaType,
  }
}

function parseReleaseArtifact(value: unknown, label: string): ReleaseArtifact {
  const record = assertPlainObject(value, label, ARTIFACT_KEYS)
  const base = parseReleaseFile(
    {
      filename: record.filename,
      bytes: record.bytes,
      sha256: record.sha256,
      mediaType: record.mediaType,
    },
    label,
    true,
  )
  return {
    ...base,
    path: assertSafeRelativePath(record.path, `${label}.path`),
  }
}

function assertArtifactRef(
  artifactsByFilename: ReadonlyMap<string, ReleaseArtifact>,
  boundFilenames: Set<string>,
  filename: string,
  expectedMediaType: ReleaseMediaType,
  label: string,
): void {
  const artifact = artifactsByFilename.get(filename)
  if (!artifact) throw new Error(`${label} references undeclared artifact "${filename}"`)
  if (artifact.mediaType !== expectedMediaType) {
    throw new Error(
      `${label} artifact "${filename}" must have mediaType "${expectedMediaType}", got "${artifact.mediaType}"`,
    )
  }
  boundFilenames.add(filename)
}

export const SUPERVISED_THREAD = "supervised-thread"
export const SUPERVISED_THREAD_NO_FORK_PROGRAM_IDS: ReadonlySet<string> = new Set([
  BLENDER_PROGRAM_ID,
  BTOP_PROGRAM_ID,
])

export function assertPreparedProfile(
  id: string,
  prepared: { readonly profile?: unknown; readonly fork?: unknown },
): void {
  if (SUPERVISED_THREAD_NO_FORK_PROGRAM_IDS.has(id)) {
    if (prepared.profile !== SUPERVISED_THREAD || prepared.fork !== null) {
      throw new Error(`${id} requires a supervised-thread receipt without fork`)
    }
    return
  }
  if (id === GIT_PROGRAM_ID) {
    if (prepared.profile !== SUPERVISED_THREAD || prepared.fork !== CONTINUATION_FORK) {
      throw new Error("Git requires a supervised-thread receipt with continuation fork")
    }
    return
  }
  if (!ORDINARY_CONTINUATION_PROGRAM_IDS.has(id)) return
  if (prepared.profile !== ORDINARY_PROFILE || prepared.fork !== CONTINUATION_FORK) {
    throw new Error(`Program "${id}" requires an ordinary receipt with continuation fork`)
  }
}

export function assertBtopCommand(program: Pick<ReleaseProgram, "path" | "aliases">): void {
  if (program.path !== "/usr/bin/btop" || program.aliases.length) {
    throw new Error("btop must install at /usr/bin/btop without aliases")
  }
}

export function assertBlenderCommand(program: Pick<ReleaseProgram, "path" | "aliases">): void {
  if (program.path !== BLENDER_CONTRACT.installPath || program.aliases.length) {
    throw new Error(`blender must install at ${BLENDER_CONTRACT.installPath} without aliases`)
  }
}

function assertProgramRoleContract(program: ReleaseProgram, label: string): void {
  assertPreparedProfile(program.id, program.prepared)
  const expectedTarget = THREADED_PROGRAM_IDS.has(program.id)
    ? WASI_TARGETS.wasip1Threads
    : WASI_TARGETS.wasip1
  if (program.target !== expectedTarget) {
    throw new Error(`${label} "${program.id}" must use target "${expectedTarget}"`)
  }
  if (REQUIRED_SYMBOL_PROGRAM_IDS.has(program.id) && program.symbols === undefined) {
    throw new Error(`${label} "${program.id}" must declare a symbols sidecar`)
  }
  if (program.id === BTOP_PROGRAM_ID) assertBtopCommand(program)
  if (program.id === BLENDER_PROGRAM_ID) assertBlenderCommand(program)
  if (program.id !== PYTHON_CONTRACT.programId) return
  if (program.path !== PYTHON_CONTRACT.installPath) {
    throw new Error(`${label}.path must equal "${PYTHON_CONTRACT.installPath}"`)
  }
  if (
    program.aliases.length !== PYTHON_CONTRACT.aliases.length ||
    program.aliases[0] !== PYTHON_CONTRACT.aliases[0] ||
    program.aliases[1] !== PYTHON_CONTRACT.aliases[1]
  ) {
    throw new Error(`${label}.aliases must equal ${JSON.stringify(PYTHON_CONTRACT.aliases)}`)
  }
}

/** What follows a program's ID in the names of its files of copies: the usual ones or all, and the rest. */
export const PROGRAM_COPIES_SUFFIXES = [".fork.wasm", ".fork-rest.wasm"] as const

export function isProgramCopiesFile(path: string): boolean {
  return PROGRAM_COPIES_SUFFIXES.some((suffix) => path.endsWith(suffix))
}

/** The names of a Wasm file and of its compressed forms. */
export function releaseWasmFile(wasm: string): ReleaseWasmFile {
  return { wasm, gzip: `${wasm}.gz`, brotli: `${wasm}.br` }
}

export function parseProgramCopies(
  value: unknown,
  programId: string,
  label: string,
): readonly ReleaseWasmFile[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  if (value.length > PROGRAM_COPIES_SUFFIXES.length) {
    throw new Error(`${label} must have at most ${PROGRAM_COPIES_SUFFIXES.length} files`)
  }
  return value.map((entry: unknown, index) => {
    const record = assertPlainObject(entry, `${label}[${index}]`, WASM_FILE_KEYS)
    const expected = releaseWasmFile(`${programId}${PROGRAM_COPIES_SUFFIXES[index]}`)
    for (const key of WASM_FILE_KEYS) {
      if (record[key] !== expected[key]) {
        throw new Error(`${label}[${index}].${key} must equal "${expected[key]}"`)
      }
    }
    return expected
  })
}

function assertWasmFileRefs(
  file: ReleaseWasmFile,
  label: string,
  artifactsByFilename: ReadonlyMap<string, ReleaseArtifact>,
  boundFilenames: Set<string>,
): void {
  for (const key of WASM_FILE_KEYS) {
    assertArtifactRef(
      artifactsByFilename,
      boundFilenames,
      file[key],
      MEDIA_TYPES[key],
      `${label}.${key}`,
    )
  }
}

function parseReleaseProgram(
  value: unknown,
  label: string,
  artifactsByFilename: ReadonlyMap<string, ReleaseArtifact>,
  boundFilenames: Set<string>,
): ReleaseProgram {
  const record = assertPlainObject(value, label, PROGRAM_KEYS)
  const id = assertProgramId(record.id, `${label}.id`)
  const target = assertNonEmptyString(record.target, `${label}.target`)
  if (!TARGET_SET.has(target)) throw new Error(`${label}.target is unsupported: "${target}"`)
  const installPath = assertInstallPath(record.path, `${label}.path`)
  if (!Array.isArray(record.aliases)) throw new Error(`${label}.aliases must be an array`)
  const aliases = record.aliases.map((alias, index) =>
    assertInstallPath(alias, `${label}.aliases[${index}]`),
  )
  const wasm = assertSafeBasename(record.wasm, `${label}.wasm`)
  const gzip = assertSafeBasename(record.gzip, `${label}.gzip`)
  const brotli = assertSafeBasename(record.brotli, `${label}.brotli`)
  const derivation = assertSafeBasename(record.derivation, `${label}.derivation`)
  if (wasm !== `${id}.wasm`) throw new Error(`${label}.wasm must equal "${id}.wasm"`)
  if (gzip !== `${id}.wasm.gz`) throw new Error(`${label}.gzip must equal "${id}.wasm.gz"`)
  if (brotli !== `${id}.wasm.br`) throw new Error(`${label}.brotli must equal "${id}.wasm.br"`)
  if (derivation !== `${id}-program.json`) {
    throw new Error(`${label}.derivation must equal "${id}-program.json"`)
  }
  assertWasmFileRefs({ wasm, gzip, brotli }, label, artifactsByFilename, boundFilenames)
  const copies = parseProgramCopies(record.copies, id, `${label}.copies`)
  for (const [index, file] of copies.entries()) {
    assertWasmFileRefs(file, `${label}.copies[${index}]`, artifactsByFilename, boundFilenames)
  }
  assertArtifactRef(
    artifactsByFilename,
    boundFilenames,
    derivation,
    MEDIA_TYPES.json,
    `${label}.derivation`,
  )
  if (
    typeof record.prepared !== "object" ||
    record.prepared === null ||
    Array.isArray(record.prepared)
  ) {
    throw new Error(`${label}.prepared must be an object`)
  }
  let symbols: string | undefined
  if (record.symbols !== undefined) {
    symbols = assertSafeBasename(record.symbols, `${label}.symbols`)
    if (symbols !== `${id}-symbols.json`) {
      throw new Error(`${label}.symbols must equal "${id}-symbols.json"`)
    }
    assertArtifactRef(
      artifactsByFilename,
      boundFilenames,
      symbols,
      MEDIA_TYPES.json,
      `${label}.symbols`,
    )
  }
  const program: ReleaseProgram = {
    id,
    target: target as WasiTargetName,
    path: installPath,
    aliases,
    wasm,
    gzip,
    brotli,
    copies,
    derivation,
    prepared: record.prepared as Readonly<Record<string, unknown>>,
    ...(symbols === undefined ? {} : { symbols }),
  }
  assertProgramRoleContract(program, label)
  return program
}

function parseSourceReceipt(
  value: unknown,
  familyName: string,
  familySourceTree: string,
  label: string,
): SourceReceipt {
  const record = assertPlainObject(value, label, SOURCE_RECEIPT_KEYS)
  if (record.schema !== SOURCE_RECEIPT_SCHEMA) {
    throw new Error(`${label}.schema must be "${SOURCE_RECEIPT_SCHEMA}"`)
  }
  const filename = assertSafeBasename(record.filename, `${label}.filename`)
  const sha256 = assertLowerHex64(record.sha256, `${label}.sha256`)
  const expectedFilename = `${familyName}-source-${sha256}.tar.gz`
  if (filename !== expectedFilename) {
    throw new Error(`${label}.filename must equal "${expectedFilename}", got "${filename}"`)
  }
  const sourceTree = assertLowerHex40(record.sourceTree, `${label}.sourceTree`)
  if (sourceTree !== familySourceTree) {
    throw new Error(`${label}.sourceTree must match family.sourceTree "${familySourceTree}"`)
  }
  return {
    schema: SOURCE_RECEIPT_SCHEMA,
    filename,
    bytes: assertPositiveSafeInt(record.bytes, `${label}.bytes`),
    sha256,
    manifestSha256: assertLowerHex64(record.manifestSha256, `${label}.manifestSha256`),
    sourceCommit: assertLowerHex40(record.sourceCommit, `${label}.sourceCommit`),
    sourceTree,
  }
}

export function assertMountPath(value: unknown, label: string): string {
  const mountPath = assertNonEmptyString(value, label)
  if (mountPath === "/") return mountPath
  if (!mountPath.startsWith("/") || mountPath.endsWith("/")) {
    throw new Error(`${label} must be an absolute directory path without a trailing slash`)
  }
  assertSafeRelativePath(mountPath.slice(1), label)
  return mountPath
}

function parsePayloadDescriptor(value: unknown, label: string): ReleasePayloadDescriptor {
  const record = assertPlainObject(value, label, PAYLOAD_DESCRIPTOR_KEYS)
  return {
    compressedBytes: assertPositiveSafeInt(record.compressedBytes, `${label}.compressedBytes`),
    compressedSha256: assertLowerHex64(record.compressedSha256, `${label}.compressedSha256`),
    tarBytes: assertPositiveSafeInt(record.tarBytes, `${label}.tarBytes`),
    payloadCount: assertPositiveSafeInt(record.payloadCount, `${label}.payloadCount`),
    payloadBytes: assertPositiveSafeInt(record.payloadBytes, `${label}.payloadBytes`),
  }
}

function parseReleasePayload(
  value: unknown,
  familyName: KnownFamily,
  label: string,
  artifactsByFilename: ReadonlyMap<string, ReleaseArtifact>,
  boundFilenames: Set<string>,
): ReleasePayload {
  const record = assertPlainObject(value, label, PAYLOAD_KEYS)
  const name = assertNonEmptyString(record.name, `${label}.name`)
  if (!PAYLOAD_NAME_PATTERN.test(name)) {
    throw new Error(`${label}.name is not a valid payload name: "${name}"`)
  }
  const filename = assertSafeBasename(record.filename, `${label}.filename`)
  const expectedFilename = payloadFilename(familyName, name)
  if (filename !== expectedFilename) {
    throw new Error(`${label}.filename must equal "${expectedFilename}"`)
  }
  assertArtifactRef(artifactsByFilename, boundFilenames, filename, MEDIA_TYPES.gzip, label)
  const descriptor = parsePayloadDescriptor(record.descriptor, `${label}.descriptor`)
  const artifact = artifactsByFilename.get(filename)!
  if (descriptor.compressedBytes !== artifact.bytes) {
    throw new Error(
      `${label}.descriptor.compressedBytes (${descriptor.compressedBytes}) must match ${filename} artifact bytes (${artifact.bytes})`,
    )
  }
  if (descriptor.compressedSha256 !== artifact.sha256) {
    throw new Error(`${label}.descriptor.compressedSha256 must match ${filename} artifact sha256`)
  }
  return {
    name,
    filename,
    mountPath: assertMountPath(record.mountPath, `${label}.mountPath`),
    descriptor,
  }
}

function parseReleasePayloads(
  value: unknown,
  familyName: KnownFamily,
  label: string,
  artifactsByFilename: ReadonlyMap<string, ReleaseArtifact>,
  boundFilenames: Set<string>,
): readonly ReleasePayload[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  const seen = new Set<string>()
  return value.map((entry, index) => {
    const payload = parseReleasePayload(
      entry,
      familyName,
      `${label}[${index}]`,
      artifactsByFilename,
      boundFilenames,
    )
    if (seen.has(payload.name)) throw new Error(`${label} has duplicate payload "${payload.name}"`)
    seen.add(payload.name)
    return payload
  })
}

function parsePayloadRequirements(
  value: unknown,
  familyName: KnownFamily,
  label: string,
): readonly ReleasePayloadRequirement[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  const seen = new Set<string>()
  return value.map((entry, index) => {
    const itemLabel = `${label}[${index}]`
    const record = assertPlainObject(entry, itemLabel, PAYLOAD_REQUIREMENT_KEYS)
    const family = assertNonEmptyString(record.family, `${itemLabel}.family`)
    if (!RELEASE_FAMILY_SET.has(family)) {
      throw new Error(`${itemLabel}.family is not a canonical family: "${family}"`)
    }
    if (family === familyName) {
      throw new Error(`${itemLabel} must name another family; own payloads are implicit`)
    }
    const payload = assertNonEmptyString(record.payload, `${itemLabel}.payload`)
    if (!PAYLOAD_NAME_PATTERN.test(payload)) {
      throw new Error(`${itemLabel}.payload is not a valid payload name: "${payload}"`)
    }
    const key = `${family}/${payload}`
    if (seen.has(key)) throw new Error(`${label} has duplicate requirement "${key}"`)
    seen.add(key)
    return { family: family as KnownFamily, payload }
  })
}

function isAllowedFamilyMetadataArtifact(
  familyName: KnownFamily,
  artifact: ReleaseArtifact,
): boolean {
  if (artifact.filename === `${familyName}-NOTICES.txt`) {
    return artifact.mediaType === MEDIA_TYPES.text
  }
  const licenseMatch = FAMILY_LICENSE_TEXT_PATTERN.exec(artifact.filename)
  if (licenseMatch && licenseMatch[1] === familyName) {
    return artifact.mediaType === MEDIA_TYPES.text
  }
  const evidenceMatch = FAMILY_EVIDENCE_JSON_PATTERN.exec(artifact.filename)
  if (evidenceMatch && evidenceMatch[1] === familyName) {
    return artifact.mediaType === MEDIA_TYPES.json
  }
  return false
}

function assertAllArtifactsBound(
  familyName: KnownFamily,
  artifacts: readonly ReleaseArtifact[],
  boundFilenames: ReadonlySet<string>,
  label: string,
): void {
  const noticesFilename = `${familyName}-NOTICES.txt`
  let hasNotices = false
  for (const artifact of artifacts) {
    if (artifact.filename === noticesFilename) hasNotices = true
    if (boundFilenames.has(artifact.filename)) continue
    if (isAllowedFamilyMetadataArtifact(familyName, artifact)) continue
    throw new Error(
      `${label} contains unbound or disallowed artifact "${artifact.filename}" (${artifact.mediaType})`,
    )
  }
  if (!hasNotices) {
    throw new Error(`${label} is missing required notices artifact "${noticesFilename}"`)
  }
}

function assertCanonicalFamilyPrograms(
  familyName: KnownFamily,
  programs: readonly ReleaseProgram[],
  label: string,
): void {
  const expected = RELEASE_PROGRAMS[familyName]
  if (programs.length !== expected.length) {
    throw new Error(
      `${label} must declare exact canonical programs (${expected.length}), got ${programs.length}`,
    )
  }
  for (let index = 0; index < expected.length; index += 1) {
    if (programs[index]?.id !== expected[index]) {
      throw new Error(
        `${label}.programs[${index}] must be "${expected[index]}" in canonical order, got "${programs[index]?.id}"`,
      )
    }
  }
}

function assertBlenderPayloads(
  payloads: readonly ReleasePayload[],
  requires: readonly ReleasePayloadRequirement[],
): void {
  const [payload] = payloads
  const [requirement] = requires
  if (
    payloads.length !== 1 ||
    payload?.name !== BLENDER_RESOURCES_PAYLOAD ||
    payload.mountPath !== BLENDER_RESOURCES_MOUNT_PATH ||
    requires.length !== 1 ||
    requirement?.family !== FAMILY.PYTHON ||
    requirement.payload !== PYTHON_STDLIB_PAYLOAD
  ) {
    throw new Error(
      `blender requires only the ${BLENDER_RESOURCES_PAYLOAD} payload at ${BLENDER_RESOURCES_MOUNT_PATH} and python/${PYTHON_STDLIB_PAYLOAD}`,
    )
  }
}

function assertConfigPayload(
  family: ConfigFamily,
  payloads: readonly ReleasePayload[],
  requires: readonly ReleasePayloadRequirement[],
): void {
  const [payload] = payloads
  const spec = FAMILY_PAYLOADS[family][0]!
  const { bytes, tarBytes } = STOCK_CONFIGS[family]
  if (
    requires.length ||
    payloads.length !== 1 ||
    payload?.name !== spec.name ||
    payload.mountPath !== spec.mountPath ||
    payload.descriptor.payloadCount !== 1 ||
    payload.descriptor.payloadBytes !== bytes ||
    payload.descriptor.tarBytes !== tarBytes
  ) {
    throw new Error(`${family} requires only the stock ${spec.name} payload at ${spec.mountPath}`)
  }
}

export function validateReleaseFamily(value: unknown, label = "family"): ReleaseFamily {
  const record = assertPlainObject(value, label, FAMILY_KEYS)
  const familyNameRaw = assertNonEmptyString(record.name, `${label}.name`)
  if (!RELEASE_FAMILY_SET.has(familyNameRaw)) {
    throw new Error(`${label}.name is not a canonical family: "${familyNameRaw}"`)
  }
  const familyName = familyNameRaw as KnownFamily
  const sourceDirectory = assertSafeRelativePath(record.sourceDirectory, `${label}.sourceDirectory`)
  if (sourceDirectory !== `packages/${familyName}`) {
    throw new Error(`${label}.sourceDirectory must equal "packages/${familyName}"`)
  }
  const sourceTree = assertLowerHex40(record.sourceTree, `${label}.sourceTree`)
  if (!Array.isArray(record.artifacts) || record.artifacts.length === 0) {
    throw new Error(`${label}.artifacts must be a non-empty array`)
  }
  const artifactsByFilename = new Map<string, ReleaseArtifact>()
  const seenLogicalPaths = new Set<string>()
  const artifacts: ReleaseArtifact[] = []
  for (let index = 0; index < record.artifacts.length; index += 1) {
    const artifact = parseReleaseArtifact(record.artifacts[index], `${label}.artifacts[${index}]`)
    if (artifactsByFilename.has(artifact.filename)) {
      throw new Error(`${label} has duplicate artifact filename "${artifact.filename}"`)
    }
    if (seenLogicalPaths.has(artifact.path)) {
      throw new Error(`${label} has duplicate logical artifact path "${artifact.path}"`)
    }
    artifactsByFilename.set(artifact.filename, artifact)
    seenLogicalPaths.add(artifact.path)
    artifacts.push(artifact)
  }
  if (!Array.isArray(record.programs) || record.programs.length === 0) {
    throw new Error(`${label}.programs must be a non-empty array`)
  }
  const boundFilenames = new Set<string>()
  const programs = record.programs.map((program, index) =>
    parseReleaseProgram(
      program,
      `${label}.programs[${index}]`,
      artifactsByFilename,
      boundFilenames,
    ),
  )
  assertCanonicalFamilyPrograms(familyName, programs, label)
  if (typeof record.spdx !== "object" || record.spdx === null || Array.isArray(record.spdx)) {
    throw new Error(`${label}.spdx must be an object`)
  }
  const correspondingSource = parseSourceReceipt(
    record.correspondingSource,
    familyName,
    sourceTree,
    `${label}.correspondingSource`,
  )
  if (artifactsByFilename.has(correspondingSource.filename)) {
    throw new Error(`${label}.correspondingSource must not appear in ${label}.artifacts`)
  }
  const payloads = parseReleasePayloads(
    record.payloads,
    familyName,
    `${label}.payloads`,
    artifactsByFilename,
    boundFilenames,
  )
  const requires = parsePayloadRequirements(record.requires, familyName, `${label}.requires`)
  if (isConfigFamily(familyName)) assertConfigPayload(familyName, payloads, requires)
  if (familyName === FAMILY.BLENDER) assertBlenderPayloads(payloads, requires)
  assertAllArtifactsBound(familyName, artifacts, boundFilenames, label)
  return {
    name: familyName,
    sourceDirectory,
    sourceTree,
    waffleHostInterface: assertPositiveSafeInt(
      record.waffleHostInterface,
      `${label}.waffleHostInterface`,
    ),
    programs,
    artifacts,
    spdx: record.spdx as Readonly<Record<string, unknown>>,
    correspondingSource,
    payloads,
    requires,
  }
}

function parseReleaseRuntime(value: unknown): ReleaseRuntime {
  const record = assertPlainObject(value, "runtime", RUNTIME_KEYS)
  if (record.name !== SDK_LOCK_CONSTANTS.runtimePackageName) {
    throw new Error(`runtime.name must be "${SDK_LOCK_CONSTANTS.runtimePackageName}"`)
  }
  const version = assertNonEmptyString(record.version, "runtime.version")
  if (!EXACT_VERSION_PATTERN.test(version)) {
    throw new Error(`runtime.version must be exact X.Y.Z, got "${version}"`)
  }
  const url = assertNonEmptyString(record.url, "runtime.url")
  const expectedUrl = expectedRuntimeTarballUrl(version)
  if (url !== expectedUrl) {
    throw new Error(`runtime.url must equal "${expectedUrl}", got "${url}"`)
  }
  return {
    name: SDK_LOCK_CONSTANTS.runtimePackageName,
    version,
    url,
    bytes: assertPositiveSafeInt(record.bytes, "runtime.bytes"),
    sha256: assertLowerHex64(record.sha256, "runtime.sha256"),
    waffleHostInterface: assertPositiveSafeInt(
      record.waffleHostInterface,
      "runtime.waffleHostInterface",
    ),
    commit: assertLowerHex40(record.commit, "runtime.commit"),
  }
}

function parseReleaseWafflify(value: unknown, runtimeVersion: string): ReleaseWafflify {
  const record = assertPlainObject(value, "wafflify", WAFFLIFY_KEYS)
  if (record.target !== SDK_LOCK_CONSTANTS.wafflifyTarget) {
    throw new Error(`wafflify.target must be "${SDK_LOCK_CONSTANTS.wafflifyTarget}"`)
  }
  const expectedTag = expectedRelayReleaseTag(runtimeVersion)
  if (record.tag !== expectedTag) {
    throw new Error(`wafflify.tag must equal "${expectedTag}"`)
  }
  const archive = parseReleaseFile(record.archive, "wafflify.archive", false)
  if (archive.filename !== SDK_LOCK_CONSTANTS.wafflifyFilename) {
    throw new Error(`wafflify.archive.filename must be "${SDK_LOCK_CONSTANTS.wafflifyFilename}"`)
  }
  if (archive.mediaType !== MEDIA_TYPES.gzip) {
    throw new Error(`wafflify.archive.mediaType must be "${MEDIA_TYPES.gzip}"`)
  }
  return {
    target: SDK_LOCK_CONSTANTS.wafflifyTarget,
    tag: expectedTag,
    archive,
    revision: assertPositiveSafeInt(record.revision, "wafflify.revision"),
    interruptRevision: assertPositiveSafeInt(
      record.interruptRevision,
      "wafflify.interruptRevision",
    ),
  }
}

function recordInstallPaths(paths: readonly string[], seenPaths: Set<string>): void {
  for (const installPath of paths) {
    if (seenPaths.has(installPath)) {
      throw new Error(`Duplicate install path or alias "${installPath}"`)
    }
    seenPaths.add(installPath)
  }
}

function recordProgramUniqueness(
  programs: readonly ReleaseProgram[],
  seenPrograms: Set<string>,
  seenPaths: Set<string>,
): void {
  for (const program of programs) {
    if (seenPrograms.has(program.id)) {
      throw new Error(`Duplicate program ID "${program.id}"`)
    }
    seenPrograms.add(program.id)
    recordInstallPaths([program.path].concat(program.aliases), seenPaths)
  }
}

function recordFamilyObjects(family: ReleaseFamily, seenObjects: Set<string>): void {
  if (seenObjects.has(family.correspondingSource.filename)) {
    throw new Error(`Duplicate public object filename "${family.correspondingSource.filename}"`)
  }
  seenObjects.add(family.correspondingSource.filename)
  for (const artifact of family.artifacts) {
    if (seenObjects.has(artifact.filename)) {
      throw new Error(`Duplicate public object filename "${artifact.filename}"`)
    }
    seenObjects.add(artifact.filename)
  }
}

function assertGlobalUniqueness(
  families: readonly ReleaseFamily[],
  runtimeHostInterface: number,
  sourceCommit: string,
): void {
  const seenFamilies = new Set<string>()
  const seenObjects = new Set<string>(RESERVED_TOP_LEVEL_OBJECTS)
  const seenPrograms = new Set<string>()
  const seenPaths = new Set<string>()

  for (const family of families) {
    if (seenFamilies.has(family.name)) {
      throw new Error(`Duplicate family in catalog: "${family.name}"`)
    }
    seenFamilies.add(family.name)
    if (family.waffleHostInterface !== runtimeHostInterface) {
      throw new Error(
        `Family "${family.name}" host interface ${family.waffleHostInterface} does not match runtime ${runtimeHostInterface}`,
      )
    }
    if (family.correspondingSource.sourceCommit !== sourceCommit) {
      throw new Error(
        `Family "${family.name}" source receipt commit does not match catalog sourceCommit`,
      )
    }
    recordFamilyObjects(family, seenObjects)
    recordProgramUniqueness(family.programs, seenPrograms, seenPaths)
  }
}

function assertPayloadRequirementsResolve(families: readonly ReleaseFamily[]): void {
  const declared = new Set<string>()
  for (const family of families) {
    for (const payload of family.payloads) declared.add(`${family.name}/${payload.name}`)
  }
  for (const family of families) {
    for (const requirement of family.requires) {
      const key = `${requirement.family}/${requirement.payload}`
      if (!declared.has(key)) {
        throw new Error(
          `Family "${family.name}" requires payload "${key}", which this catalog does not declare`,
        )
      }
    }
  }
}

function assertFullCanonicalSet(families: readonly ReleaseFamily[]): void {
  const present = new Set(families.map((family) => family.name))
  const missing = CANONICAL_FAMILIES.filter((family) => !present.has(family))
  if (missing.length > 0) {
    throw new Error(
      `Full release requires all ${CANONICAL_FAMILIES.length} canonical families, missing: ${missing.join(", ")}`,
    )
  }
  const expectedOrder = RELEASE_FAMILIES.filter((family) => present.has(family))
  let canonicalPrograms = 0
  for (let index = 0; index < expectedOrder.length; index += 1) {
    const family = families[index]
    if (!family || family.name !== expectedOrder[index]) {
      throw new Error(`families[${index}] must be "${expectedOrder[index]}" in canonical order`)
    }
    if (CANONICAL_FAMILY_SET.has(family.name)) {
      canonicalPrograms += family.programs.length
    }
  }
  if (canonicalPrograms !== CANONICAL_PROGRAM_COUNT) {
    throw new Error(
      `Full release must contain exactly ${CANONICAL_PROGRAM_COUNT} canonical programs, got ${canonicalPrograms}`,
    )
  }
}

function assertPublishInvariants(
  dirty: boolean,
  tagState: string,
  licenseGate: Readonly<Record<string, unknown>>,
): void {
  if (dirty) throw new Error("Publish catalog cannot have dirty: true")
  if (tagState !== TAG_STATES.cleanAnnotated) {
    throw new Error(`Publish catalog requires tagState "${TAG_STATES.cleanAnnotated}"`)
  }
  if (licenseGate.passed !== true) {
    throw new Error("Publish catalog requires licenseGate.passed === true")
  }
}

export function validateReleaseCatalog(
  value: unknown,
  options: { readonly requireFullSet?: boolean } = {},
): ProgramReleaseCatalog {
  assertReleaseSchemaVersion(value)
  const root = assertPlainObject(value, "release catalog", RELEASE_KEYS)
  const operation = assertNonEmptyString(root.operation, "operation")
  if (operation !== RELEASE_OPERATIONS.dryRun && operation !== RELEASE_OPERATIONS.publish) {
    throw new Error(`operation must be "dry-run" or "publish", got "${operation}"`)
  }
  const tag = assertNonEmptyString(root.tag, "tag")
  const tagMatch = RELEASE_TAG_PATTERN.exec(tag)
  if (!tagMatch) throw new Error(`tag must match programs-vX.Y.Z, got "${tag}"`)
  const version = assertNonEmptyString(root.version, "version")
  const expectedVersion = `${tagMatch[1]}.${tagMatch[2]}.${tagMatch[3]}`
  if (version !== expectedVersion) {
    throw new Error(`version must match tag version "${expectedVersion}", got "${version}"`)
  }
  const sourceCommit = assertLowerHex40(root.sourceCommit, "sourceCommit")
  if (typeof root.dirty !== "boolean") throw new Error("dirty must be a boolean")
  const tagState = assertNonEmptyString(root.tagState, "tagState")
  if (tagState !== TAG_STATES.cleanAnnotated && tagState !== TAG_STATES.untagged) {
    throw new Error(`tagState is invalid: "${tagState}"`)
  }
  const assetBase = assertNonEmptyString(root.assetBase, "assetBase")
  const expectedBase = expectedAssetBase(tag)
  if (assetBase !== expectedBase) {
    throw new Error(`assetBase must equal "${expectedBase}", got "${assetBase}"`)
  }
  const runtime = parseReleaseRuntime(root.runtime)
  const wafflify = parseReleaseWafflify(root.wafflify, runtime.version)
  if (
    typeof root.licenseGate !== "object" ||
    root.licenseGate === null ||
    Array.isArray(root.licenseGate)
  ) {
    throw new Error("licenseGate must be an object")
  }
  const licenseGate = root.licenseGate as Readonly<Record<string, unknown>>
  if (operation === RELEASE_OPERATIONS.publish) {
    assertPublishInvariants(root.dirty, tagState, licenseGate)
  }
  assertFamilyGroups(root)
  if (!Array.isArray(root.families) || root.families.length === 0) {
    throw new Error("families must be a non-empty array")
  }
  const families = root.families.map((family, index) =>
    validateReleaseFamily(family, `families[${index}]`),
  )
  assertGlobalUniqueness(families, runtime.waffleHostInterface, sourceCommit)
  assertPayloadRequirementsResolve(families)
  if (options.requireFullSet === true || operation === RELEASE_OPERATIONS.publish) {
    assertFullCanonicalSet(families)
  }
  return {
    schema: RELEASE_SCHEMA_VERSION,
    operation,
    tag,
    version,
    sourceCommit,
    dirty: root.dirty,
    tagState,
    assetBase,
    runtime,
    wafflify,
    licenseGate,
    baseFamilies: BASE_FAMILIES,
    shellFamilies: SHELL_FAMILIES,
    families,
  }
}

export function parseReleaseCatalogJson(
  source: string,
  options: { readonly requireFullSet?: boolean } = {},
): ProgramReleaseCatalog {
  const byteLength = Buffer.byteLength(source, "utf8")
  if (byteLength > CATALOG_MAX_BYTES) {
    throw new Error(`Catalog exceeds ${CATALOG_MAX_BYTES} byte limit (${byteLength} bytes)`)
  }
  return validateReleaseCatalog(parseStrictJson(source), options)
}
