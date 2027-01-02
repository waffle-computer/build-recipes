import assert from "node:assert/strict"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { WASI_THREADS_TARGET, runtimeBuildInputs, wasiTarget } from "@waffle-os/runtime/tooling"
import { programLocaleImplementation } from "../../../tools/program-locales/prepare.ts"
import { readCommittedSdkLock } from "../../../tools/runtime-bootstrap.ts"
import {
  effectiveBuildEnv,
  hashDirectoryTree,
  hashTrackedInputs,
  measureCargoToolchain,
  measureNodeToolchain,
  measureWasiSdk,
  measureWasmOpt,
  requiredEnv,
  sha256,
  type CargoToolchainFingerprint,
  type CompilerFingerprint,
  type ExecutableFingerprint,
  type NodeToolchainFingerprint,
  type TrackedFileDigest,
  type WasiSdkFingerprint,
  type WasmOptFingerprint,
} from "../../../tools/staged-cache/primitives.ts"
import { extractBuildFamilyProducerRecipe } from "../../../tools/staged-cache/workflow.ts"
import { clearOracleIdentity } from "./build-clear.ts"
import { familyRecipe, workspaceRoot } from "./build-config.ts"

export { hashDirectoryTree }
export type CoreutilsExecutableFingerprint = ExecutableFingerprint
export type CoreutilsCompilerFingerprint = CompilerFingerprint

export interface CoreutilsStagedKeyToolchains {
  readonly node: NodeToolchainFingerprint
  readonly bun: {
    readonly version: string
    readonly revision: string
  }
  readonly compiler: CompilerFingerprint
  readonly cargo: CargoToolchainFingerprint
  readonly wasiSdk: WasiSdkFingerprint
  readonly wasmOpt: WasmOptFingerprint
  readonly clearOracle: unknown
  readonly locales: unknown
}

export interface CoreutilsStagedKeyOptions {
  readonly root?: string
  readonly env?: NodeJS.ProcessEnv
  readonly workflowText?: string
  readonly buildFamilyActionText?: string
  readonly toolchains?: CoreutilsStagedKeyToolchains
  readonly fileHashes?: readonly TrackedFileDigest[]
}

const requiredProducerAnchors = [
  "setup-tools",
  "program-sdk",
  "program-optimizer",
  "wasi-libc-cache",
] as const

export const coreutilsStagedTrackedInputPaths: readonly string[] = [
  "bun.lock",
  "bunfig.toml",
  "package.json",
  "waffle-sdk.lock.json",
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  ".github/actions/program-optimizer",
  ".github/actions/program-sdk",
  ".github/actions/setup-tools",
  ".github/actions/rust-build-cache",
  ".github/actions/wasi-libc-cache",
  ".github/actions/build-family",
  "scripts/build-family.ts",
  "scripts/traced-build.ts",
  "tools/offline/build-paths.ts",
  "tools/linked-artifacts.ts",
  "tools/linked-imports",
  "tools/program-admission.ts",
  "tools/program-notices.ts",
  "tools/runtime-bootstrap.ts",
  "tools/sdk-lock.ts",
  "tools/notices",
  "tools/staged-cache",
  "tools/threads/program-stack.ts",
  "tools/wafflify-cli.ts",
  "tools/threads/wasm-reader.ts",
  "tools/program-locales",
  "tools/licenses",
  "packages/program-support",
  "packages/coreutils/Cargo.toml",
  "packages/coreutils/package.json",
  "packages/coreutils/package-artifacts.json",
  "packages/coreutils/compiled-notices.txt",
  "packages/coreutils/compiled-sources.json",
  "packages/coreutils/programs.provisional.json",
  "packages/coreutils/sources.lock.json",
  "packages/coreutils/src",
  "packages/coreutils/crates",
  "packages/coreutils/vendor",
  "packages/coreutils/clear",
  "packages/coreutils/provenance",
  "packages/coreutils/scripts",
]

/** Extracts the workflow-level and `build-family` producer configuration affecting Coreutils outputs. */
export function extractCoreutilsProducerRecipe(
  workflowText: string,
  buildFamilyActionText?: string,
) {
  return extractBuildFamilyProducerRecipe({
    workflowText,
    buildFamilyActionText,
    requiredAnchors: requiredProducerAnchors,
    label: "Coreutils",
  })
}

function measureLiveToolchains(root: string, env: NodeJS.ProcessEnv): CoreutilsStagedKeyToolchains {
  const { compiler, cargo } = measureCargoToolchain(root, env)
  return {
    node: measureNodeToolchain(root, env),
    bun: { version: Bun.version, revision: Bun.revision },
    compiler,
    cargo,
    wasiSdk: measureWasiSdk(root, env, [wasiTarget, WASI_THREADS_TARGET]),
    wasmOpt: measureWasmOpt(root, env),
    clearOracle: clearOracleIdentity(),
    locales: programLocaleImplementation(),
  }
}

/**
 * Computes the exact-input Coreutils staged cache key from the workflow producer recipe,
 * SDK lock, live runner and toolchain identities, dual WASI targets, effective build environment,
 * and tracked files.
 */
export function coreutilsStagedCacheKey(options: CoreutilsStagedKeyOptions = {}): string {
  const root = realpathSync(resolve(options.root ?? familyRecipe.root))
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
    schema: "waffle-coreutils-staged-key/v3",
    targets: [wasiTarget, WASI_THREADS_TARGET],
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
    workflowProducer: extractCoreutilsProducerRecipe(workflowText, buildFamilyActionText),
    toolchains: options.toolchains ?? measureLiveToolchains(root, env),
    effectiveEnv: effectiveBuildEnv(env),
    files:
      options.fileHashes ?? hashTrackedInputs(root, coreutilsStagedTrackedInputPaths, "Coreutils"),
  }

  const digest = sha256(JSON.stringify(payload))
  return `${runnerOs}-${runnerArch}-${imageOs}-${imageVersion}-coreutils-staged-v3-${digest}`
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 2, "Usage: bun packages/coreutils/scripts/staged-cache-key.ts")
  console.log(coreutilsStagedCacheKey({ root: workspaceRoot }))
}
