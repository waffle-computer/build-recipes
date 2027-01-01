import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  WASI_THREADS_TARGET,
  runtimeBuildInputs,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import { TERMINFO_INPUTS } from "../terminfo-inputs.ts"
import { programLocaleImplementation } from "../program-locales/prepare.ts"
import { FAMILY, type CanonicalFamily, type KnownFamily } from "../release-schema.ts"
import { readCommittedSdkLock } from "../runtime-bootstrap.ts"
import {
  BLENDER_STATIC_LIBRARIES,
  FAMILY_STATIC_LIBRARIES,
  readStaticLibraryLock,
  STATIC_LIBS_LOCK_PATH,
  staticLibraryClosure,
  staticLibraryInputs,
  staticLibrarySourceInputs,
} from "../static-libraries.ts"
import {
  effectiveBuildEnv,
  hashTrackedInputs,
  measureCargoToolchain,
  measureHostTool,
  measureNodeToolchain,
  measureWasiSdk,
  measureWasmOpt,
  requiredEnv,
  type CargoToolchainFingerprint,
  type CompilerFingerprint,
  type HostToolFingerprint,
  type NodeToolchainFingerprint,
  type TrackedFileDigest,
  type WasiSdkFingerprint,
  type WasmOptFingerprint,
} from "./primitives.ts"
import { extractBuildFamilyProducerRecipe } from "./workflow.ts"
import {
  isStagedProgramFamily,
  sha256,
  stagedProgramFamilies,
  type StagedProgramFamily,
} from "./snapshot.ts"
export {
  isStagedProgramFamily,
  stagedProgramFamilies,
  type StagedProgramFamily,
} from "./snapshot.ts"

export interface FamilyKeySpec {
  readonly family: StagedProgramFamily
  readonly targets: readonly WasiTarget[]
  readonly cpp?: boolean
  readonly needsCargo: boolean
  readonly needsNativeCc: boolean
  readonly needsBison: boolean
  readonly needsCmakeNinja: boolean
  readonly needsLocales: boolean
  readonly needsPythonDriver: boolean
  readonly requiredAnchors: readonly string[]
  readonly trackedInputPaths: readonly string[]
}

export interface FamilyStagedKeyToolchains {
  readonly node: NodeToolchainFingerprint
  readonly bun: { readonly version: string; readonly revision: string }
  readonly wasiSdk: WasiSdkFingerprint
  readonly wasmOpt: WasmOptFingerprint
  readonly compiler?: CompilerFingerprint
  readonly cargo?: CargoToolchainFingerprint
  readonly cc?: HostToolFingerprint
  readonly bison?: HostToolFingerprint
  readonly cmake?: HostToolFingerprint
  readonly ninja?: HostToolFingerprint
  readonly python3?: HostToolFingerprint
  readonly locales?: unknown
}

export interface ProgramStagedKeyOptions {
  readonly root?: string
  readonly env?: NodeJS.ProcessEnv
  readonly workflowText?: string
  readonly buildFamilyActionText?: string
  readonly toolchains?: FamilyStagedKeyToolchains
  readonly fileHashes?: readonly TrackedFileDigest[]
  readonly localeImplementation?: () => unknown
  readonly requiredAnchors?: readonly string[]
}

const workspaceRoot = resolve(import.meta.dirname, "../..")

export const SHARED_ROOT_SOURCE_FILES: readonly string[] = [
  "LICENSE",
  "REBUILDING.md",
  "waffle-sdk.lock.json",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
]

export const SHARED_SOURCE_PREFIXES: readonly string[] = ["tools/", "scripts/"]

export const SHARED_RUST_ROOT_FILES: readonly string[] = [
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
]

export const SHARED_RUST_CRATE_DIRS: readonly string[] = ["packages/program-support"]

const RUST_SOURCE_FAMILIES: ReadonlySet<KnownFamily> = new Set([
  "coreutils",
  FAMILY.HOSTCTL,
  FAMILY.INIT,
  "ripgrep",
])

export function isRustFamily(family: KnownFamily): boolean {
  return RUST_SOURCE_FAMILIES.has(family)
}

/** The packages in the root `Cargo.toml`. Cargo reads all their manifests to build any of them. */
function cargoWorkspacePackages(): readonly string[] {
  const manifest = Bun.TOML.parse(readFileSync(resolve(workspaceRoot, "Cargo.toml"), "utf8"))
  const { workspace } = manifest as { readonly workspace: { readonly members: readonly string[] } }
  const packages = workspace.members.map((member) => member.split("/").slice(0, 2).join("/"))
  return Array.from(new Set(packages))
}

function rustTrees(family: KnownFamily): readonly string[] {
  const own = `packages/${family}`
  const workspace = cargoWorkspacePackages()
  const others = workspace.includes(own) ? workspace : SHARED_RUST_CRATE_DIRS
  return Array.from(new Set([own].concat(others)))
}

const BLENDER_EXTRA_SOURCE_TREES = [
  "packages/python",
  "packages/wink",
  "packages/epoxy-wink",
  "packages/webgpu-sdk",
] as const

export function requiredSourceInputsForFamily(family: KnownFamily): {
  readonly requiredFiles: readonly string[]
  readonly requiredTrees: readonly string[]
  readonly requiredTrackedPrefixes: readonly string[]
} {
  if (family === FAMILY.BLENDER) {
    const lock = readStaticLibraryLock(workspaceRoot)
    const libs = staticLibraryClosure(lock, BLENDER_STATIC_LIBRARIES)
    const inputs = staticLibraryInputs(libs)
    return {
      requiredFiles: SHARED_ROOT_SOURCE_FILES.concat(inputs.files),
      requiredTrees: [`packages/${family}`].concat(BLENDER_EXTRA_SOURCE_TREES, inputs.trees),
      requiredTrackedPrefixes: SHARED_SOURCE_PREFIXES,
    }
  }
  const isRust = isRustFamily(family)
  const staticLibraries = staticLibrarySourceInputs(family)
  return {
    requiredFiles: (isRust
      ? SHARED_ROOT_SOURCE_FILES.concat(SHARED_RUST_ROOT_FILES)
      : SHARED_ROOT_SOURCE_FILES
    ).concat(staticLibraries.files, family === FAMILY.LESS ? TERMINFO_INPUTS : []),
    requiredTrees: (isRust ? rustTrees(family) : [`packages/${family}`]).concat(
      staticLibraries.trees,
    ),
    requiredTrackedPrefixes: SHARED_SOURCE_PREFIXES,
  }
}

/**
 * Compute a deterministic SHA-256 digest over every tracked Git blob at `sourceCommit`
 * that belongs to `family`'s declared build inputs (`packages/<family>/`, shared files,
 * shared Rust trees, and shared `tools/` + `scripts/` prefixes).
 */
export function computeFamilyInputDigest(
  repoRoot: string,
  family: KnownFamily,
  sourceCommit: string,
): string {
  const { requiredFiles, requiredTrees, requiredTrackedPrefixes } =
    requiredSourceInputsForFamily(family)
  const requiredFileSet = new Set(requiredFiles)
  const prefixes = requiredTrees.map((tree) => `${tree}/`).concat(requiredTrackedPrefixes)
  const rawTree = execFileSync("git", ["ls-tree", "-r", "-z", sourceCommit], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
  const pairs: string[] = []
  for (const record of rawTree.split("\0")) {
    if (record.length === 0) continue
    const tabIndex = record.indexOf("\t")
    if (tabIndex <= 0) continue
    const header = record.slice(0, tabIndex).split(" ")
    if (header[1] !== "blob") continue
    const relPath = record.slice(tabIndex + 1)
    if (requiredFileSet.has(relPath) || prefixes.some((prefix) => relPath.startsWith(prefix))) {
      pairs.push(`${header[2]} ${relPath}\n`)
    }
  }
  assert.ok(pairs.length > 0, `No tracked build inputs found for ${family} at ${sourceCommit}`)
  pairs.sort()
  const hash = createHash("sha256")
  hash.update(`waffle-family-input-digest/1\n${family}\n${sourceCommit}\n`)
  for (const line of pairs) hash.update(line)
  return hash.digest("hex")
}

const sharedBaseInputs: readonly string[] = [
  "bun.lock",
  "bunfig.toml",
  "package.json",
  "waffle-sdk.lock.json",
  ".github/actions/program-optimizer",
  ".github/actions/program-sdk",
  ".github/actions/setup-tools",
  ".github/actions/wasi-libc-cache",
  "scripts/build-family-specs.ts",
  "scripts/build-family.ts",
  "scripts/traced-build.ts",
  "tools/offline",
  "tools/linked-artifacts.ts",
  "tools/linked-imports",
  "tools/program-admission.ts",
  "tools/program-notices.ts",
  "tools/threads/program-stack.ts",
  "tools/payloads",
  "tools/runtime-bootstrap.ts",
  "tools/script-templates.ts",
  "tools/sdk-lock.ts",
  "tools/notices",
  "tools/staged-cache",
  "tools/threads/function-names.ts",
  "tools/threads/usual-forks.ts",
  "tools/wafflify-cli.ts",
  "tools/threads/wasm-reader.ts",
  "tools/licenses",
]

const sharedRustInputs: readonly string[] = SHARED_RUST_ROOT_FILES.concat(
  [".github/actions/rust-build-cache", "tools/program-locales"],
  SHARED_RUST_CRATE_DIRS,
)

export const familyKeySpecs: Readonly<Record<StagedProgramFamily, FamilyKeySpec>> = {
  awk: {
    family: "awk",
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: true,
    needsBison: true,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      "packages/awk",
    ]),
  },
  [FAMILY.BASH]: {
    family: FAMILY.BASH,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: true,
    needsBison: true,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      `packages/${FAMILY.BASH}`,
      "scripts/shell-wasi-harness.ts",
    ]),
  },
  [FAMILY.BINUTILS]: {
    family: FAMILY.BINUTILS,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: true,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      ".github/actions/wasi-sdk",
      "scripts/download-upstream-archives.ts",
      "scripts/provision-wasi-libc.ts",
      "tools/libtool-flags.ts",
      "tools/pinned-source.ts",
      "tools/release-schema.ts",
      `packages/${FAMILY.BINUTILS}`,
    ]),
  },
  [FAMILY.BTOP]: {
    family: FAMILY.BTOP,
    targets: [WASI_THREADS_TARGET],
    cpp: true,
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: true,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      ".github/actions/wasi-sdk",
      "scripts/download-upstream-archives.ts",
      "scripts/provision-wasi-libc.ts",
      "tools/pinned-source.ts",
      "tools/release-schema.ts",
      `packages/${FAMILY.BTOP}`,
    ]),
  },
  [FAMILY.FASTFETCH]: {
    family: FAMILY.FASTFETCH,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: true,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      ".github/actions/wasi-sdk",
      "scripts/download-upstream-archives.ts",
      "scripts/provision-wasi-libc.ts",
      "tools/pinned-source.ts",
      "tools/release-schema.ts",
      `packages/${FAMILY.FASTFETCH}`,
    ]),
  },
  [FAMILY.FILE]: {
    family: FAMILY.FILE,
    targets: [wasiTarget],
    // The static library builds need it for CMake, also when they run again without a network.
    cpp: true,
    needsCargo: false,
    // Compiles the program that compiles the database.
    needsNativeCc: true,
    needsBison: false,
    needsCmakeNinja: true,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      `packages/${FAMILY.FILE}`,
    ]),
  },
  [FAMILY.GZIP]: {
    family: FAMILY.GZIP,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: true,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      "tools/pinned-source.ts",
      "packages/gzip",
    ]),
  },
  [FAMILY.DASH]: {
    family: FAMILY.DASH,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: true,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      `packages/${FAMILY.DASH}`,
      "scripts/shell-wasi-harness.ts",
    ]),
  },
  diffutils: {
    family: "diffutils",
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: true,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      "packages/diffutils",
    ]),
  },
  findutils: {
    family: "findutils",
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: true,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      "tools/pinned-source.ts",
      "packages/findutils",
    ]),
  },
  "git-wasi": {
    family: "git-wasi",
    targets: [WASI_THREADS_TARGET],
    needsCargo: false,
    needsNativeCc: true,
    needsBison: false,
    needsCmakeNinja: true,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      "packages/git-wasi",
      "tools/threads/git-fixtures.ts",
    ]),
  },
  [FAMILY.GREP]: {
    family: FAMILY.GREP,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/wasi-sdk",
      "scripts/download-upstream-archives.ts",
      "scripts/provision-wasi-libc.ts",
      "tools/pinned-source.ts",
      "packages/grep",
    ]),
  },
  [FAMILY.HOSTCTL]: {
    family: FAMILY.HOSTCTL,
    targets: [wasiTarget],
    needsCargo: true,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat(sharedRustInputs, [`packages/${FAMILY.HOSTCTL}`]),
  },
  [FAMILY.INIT]: {
    family: FAMILY.INIT,
    targets: [wasiTarget],
    needsCargo: true,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat(sharedRustInputs, [`packages/${FAMILY.INIT}`]),
  },
  jq: {
    family: "jq",
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: true,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      "packages/jq",
      "tools/libtool-flags.ts",
    ]),
  },
  [FAMILY.MAKE]: {
    family: FAMILY.MAKE,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      "tools/pinned-source.ts",
      "packages/make",
    ]),
  },
  [FAMILY.PATCH]: {
    family: FAMILY.PATCH,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      "tools/pinned-source.ts",
      "packages/patch",
    ]),
  },
  [FAMILY.LESS]: {
    family: FAMILY.LESS,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: true,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat(TERMINFO_INPUTS, [
      ".github/actions/wasi-sdk",
      "scripts/download-upstream-archives.ts",
      "scripts/provision-wasi-libc.ts",
      "tools/pinned-source.ts",
      "tools/release-schema.ts",
      `packages/${FAMILY.LESS}`,
    ]),
  },
  [FAMILY.LIBARCHIVE]: {
    family: FAMILY.LIBARCHIVE,
    targets: [wasiTarget],
    cpp: true,
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: true,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      ".github/actions/wasi-sdk",
      "scripts/download-upstream-archives.ts",
      "scripts/provision-wasi-libc.ts",
      "tools/pinned-source.ts",
      "tools/release-schema.ts",
      `packages/${FAMILY.LIBARCHIVE}`,
    ]),
  },
  python: {
    family: "python",
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: true,
    needsBison: false,
    needsCmakeNinja: true,
    needsLocales: false,
    needsPythonDriver: true,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/python-driver",
      ".github/actions/ubuntu-main-archive",
      "packages/python",
    ]),
  },
  ripgrep: {
    family: "ripgrep",
    targets: [wasiTarget, WASI_THREADS_TARGET],
    needsCargo: true,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat(sharedRustInputs, ["packages/ripgrep"]),
  },
  [FAMILY.SED]: {
    family: FAMILY.SED,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      ".github/actions/wasi-sdk",
      "scripts/download-upstream-archives.ts",
      "scripts/provision-wasi-libc.ts",
      "tools/pinned-source.ts",
      "tools/release-schema.ts",
      "packages/sed",
    ]),
  },
  [FAMILY.SQLITE3]: {
    family: FAMILY.SQLITE3,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      ".github/actions/wasi-sdk",
      "scripts/download-upstream-archives.ts",
      "scripts/provision-wasi-libc.ts",
      "tools/pinned-source.ts",
      "tools/release-schema.ts",
      `packages/${FAMILY.SQLITE3}`,
    ]),
  },
  tar: {
    family: "tar",
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: true,
    needsBison: false,
    needsCmakeNinja: true,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/ubuntu-main-archive",
      "packages/tar",
    ]),
  },
  [FAMILY.TREE]: {
    family: FAMILY.TREE,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/wasi-sdk",
      "scripts/download-upstream-archives.ts",
      "scripts/provision-wasi-libc.ts",
      "tools/pinned-source.ts",
      "tools/release-schema.ts",
      `packages/${FAMILY.TREE}`,
    ]),
  },
  [FAMILY.UTIL_LINUX]: {
    family: FAMILY.UTIL_LINUX,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/wasi-sdk",
      "scripts/download-upstream-archives.ts",
      "scripts/provision-wasi-libc.ts",
      "tools/offline/raw-only-args.ts",
      "tools/pinned-source.ts",
      "tools/release-schema.ts",
      `packages/${FAMILY.UTIL_LINUX}`,
    ]),
  },
  [FAMILY.XAN]: {
    family: FAMILY.XAN,
    targets: [WASI_THREADS_TARGET],
    // The Rust SDK of the locked runtime pins its own compiler.
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      ".github/actions/wasi-sdk",
      "tools/pinned-source.ts",
      "tools/release-schema.ts",
      `packages/${FAMILY.XAN}`,
    ]),
  },
  [FAMILY.YQ]: {
    family: FAMILY.YQ,
    targets: [wasiTarget],
    needsCargo: false,
    needsNativeCc: false,
    needsBison: false,
    needsCmakeNinja: false,
    needsLocales: false,
    needsPythonDriver: false,
    requiredAnchors: ["setup-tools", "program-sdk", "program-optimizer", "wasi-libc-cache"],
    trackedInputPaths: sharedBaseInputs.concat([
      "scripts/download-upstream-archives.ts",
      "tools/pinned-source.ts",
      "tools/release-schema.ts",
      `packages/${FAMILY.YQ}`,
    ]),
  },
}

function measureFamilyToolchains(
  spec: FamilyKeySpec,
  root: string,
  env: NodeJS.ProcessEnv,
  localeImplementation?: () => unknown,
): FamilyStagedKeyToolchains {
  const cargoTool = spec.needsCargo ? measureCargoToolchain(root, env) : undefined
  if (spec.needsLocales) {
    assert.ok(
      localeImplementation,
      `Family ${spec.family} requires localeImplementation provider for cache key calculation`,
    )
  }
  return {
    node: measureNodeToolchain(root, env),
    bun: { version: Bun.version, revision: Bun.revision },
    wasiSdk: measureWasiSdk(root, env, spec.targets, spec.cpp),
    wasmOpt: measureWasmOpt(root, env),
    ...(cargoTool ? { compiler: cargoTool.compiler, cargo: cargoTool.cargo } : {}),
    ...(spec.needsNativeCc ? { cc: measureHostTool("cc", ["--version"], root, env) } : {}),
    ...(spec.needsBison ? { bison: measureHostTool("bison", ["--version"], root, env) } : {}),
    ...(spec.needsCmakeNinja
      ? {
          cmake: measureHostTool("cmake", ["--version"], root, env),
          ninja: measureHostTool("ninja", ["--version"], root, env),
        }
      : {}),
    ...(spec.needsPythonDriver
      ? { python3: measureHostTool("python3", ["--version"], root, env) }
      : {}),
    ...(spec.needsLocales && localeImplementation ? { locales: localeImplementation() } : {}),
  }
}

export function programStagedCacheKey(
  family: StagedProgramFamily,
  options: ProgramStagedKeyOptions = {},
): string {
  const spec = familyKeySpecs[family]
  const root = realpathSync(resolve(options.root ?? workspaceRoot))
  const env = options.env ?? process.env
  const runnerOs = requiredEnv(env, "RUNNER_OS")
  const runnerArch = requiredEnv(env, "RUNNER_ARCH")
  const imageOs = requiredEnv(env, "ImageOS")
  const imageVersion = requiredEnv(env, "ImageVersion")
  const workflowText =
    options.workflowText ?? readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8")
  const buildActionPath = resolve(root, ".github/actions/build-family/action.yml")
  const buildFamilyActionText =
    options.buildFamilyActionText ??
    (existsSync(buildActionPath) ? readFileSync(buildActionPath, "utf8") : undefined)

  const lock = readCommittedSdkLock(root)
  const sdkInputs = runtimeBuildInputs()
  const payload = {
    schema: `waffle-recipes-staged-key/v1/${family}`,
    targets: spec.targets,
    runner: {
      os: runnerOs,
      arch: runnerArch,
      imageOs,
      imageVersion,
      workspaceRoot: root,
    },
    sdkLock: lock,
    sdkRuntime: {
      version: sdkInputs.version,
      waffleHostInterface: sdkInputs.waffleHostInterface,
      revision: sdkInputs.revision,
      interruptRevision: sdkInputs.interruptRevision,
      transformer: sdkInputs.transformer,
    },
    workflowProducer: extractBuildFamilyProducerRecipe({
      workflowText,
      buildFamilyActionText,
      requiredAnchors: options.requiredAnchors ?? spec.requiredAnchors,
      label: family,
    }),
    toolchains:
      options.toolchains ??
      measureFamilyToolchains(
        spec,
        root,
        env,
        options.localeImplementation ?? programLocaleImplementation,
      ),
    effectiveEnv: effectiveBuildEnv(env),
    staticLibraries: familyStaticLibraryPins(root, family),
    files: options.fileHashes ?? hashTrackedInputs(root, familyKeyPaths(family), family),
  }

  const digest = sha256(JSON.stringify(payload))
  return `${runnerOs}-${runnerArch}-${imageOs}-${imageVersion}-${family}-staged-v1-${digest}`
}

/** All the files in the repository that a staged build of the family depends on. */
export function familyKeyPaths(family: StagedProgramFamily): readonly string[] {
  return familyKeySpecs[family].trackedInputPaths.concat(staticLibraryTrackedPaths(family))
}

function staticLibraryTrackedPaths(family: CanonicalFamily): readonly string[] {
  const inputs = staticLibrarySourceInputs(family)
  return inputs.files.concat(inputs.trees).filter((path) => path !== STATIC_LIBS_LOCK_PATH)
}

function familyStaticLibraryPins(root: string, family: CanonicalFamily) {
  const libraries = FAMILY_STATIC_LIBRARIES[family] ?? []
  if (libraries.length === 0) return []
  const lock = readStaticLibraryLock(root)
  return libraries.map((library) => ({ library, pin: lock[library] }))
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const family = process.argv[2]
  assert.ok(
    process.argv.length === 3 && family && isStagedProgramFamily(family),
    `Usage: bun tools/staged-cache/program-key.ts <${stagedProgramFamilies.join("|")}>`,
  )
  console.log(programStagedCacheKey(family, { root: workspaceRoot }))
}
