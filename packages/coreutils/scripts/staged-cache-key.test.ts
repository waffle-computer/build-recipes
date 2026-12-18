import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { readWasiLibcPin, runtimeBuildInputs } from "@waffle-os/runtime/tooling"
import { hashTrackedInputs } from "../../../tools/staged-cache/primitives.ts"
import { workspaceRoot } from "./build-config.ts"
import {
  coreutilsStagedCacheKey,
  coreutilsStagedTrackedInputPaths,
  extractCoreutilsProducerRecipe,
  hashDirectoryTree,
  type CoreutilsStagedKeyToolchains,
} from "./staged-cache-key.ts"

const workflowPath = resolve(workspaceRoot, ".github/workflows/ci.yml")
const buildActionPath = resolve(workspaceRoot, ".github/actions/build-family/action.yml")
const baseWorkflow = readFileSync(workflowPath, "utf8")
const baseBuildAction = readFileSync(buildActionPath, "utf8")

const pinnedWasiLibc = readWasiLibcPin(runtimeBuildInputs().root)
const pinnedSdkVersion = `${pinnedWasiLibc.wasiSdkBuildVersion}\nwasi-libc: ${pinnedWasiLibc.wasiSdkLibcRevision}\nllvm: ${pinnedWasiLibc.llvmRevision.slice(0, 12)}\n`

const baseEnv: NodeJS.ProcessEnv = {
  RUNNER_OS: "Linux",
  RUNNER_ARCH: "X64",
  ImageOS: "ubuntu24",
  ImageVersion: "20261201.1.0",
  WASI_SDK_PATH: `/home/runner/work/_temp/wasi-sdk-${pinnedWasiLibc.wasiSdkVersion}-x86_64-linux`,
}

const baseToolchains: CoreutilsStagedKeyToolchains = {
  node: {
    version: "v26.12.1",
    zlib: "1.3.1",
    brotli: "1.1.0",
    binarySha256: "a".repeat(64),
  },
  bun: { version: "1.4.4", revision: "test" },
  compiler: {
    command: "rustc",
    version: "rustc 1.98.1",
    sysroot: "/rustup/toolchains/1.98.1",
    binarySha256: "1".repeat(64),
    sysrootBinarySha256: "3".repeat(64),
    wrapper: null,
    workspaceWrapper: null,
  },
  cargo: {
    command: "cargo",
    version: "cargo 1.98.1",
    binarySha256: "2".repeat(64),
    effectiveConfig: {},
  },
  wasiSdk: {
    identities: {
      "wasm32-wasip1": "b".repeat(64),
      "wasm32-wasip1-threads": "e".repeat(64),
    },
    version: pinnedSdkVersion,
    treeSha256: "c".repeat(64),
  },
  wasmOpt: {
    version: "wasm-opt version 133 (version_133)",
    binarySha256: "d".repeat(64),
    policy: "waffle-program-size-v2",
    flags: ["-Oz"],
    env: { BINARYEN_CORES: "1", LC_ALL: "C", TZ: "UTC" },
    releaseEnv: { CARGO_PROFILE_RELEASE_OPT_LEVEL: "z" },
  },
  clearOracle: { recipe: "ncurses-6.6-clear-v3" },
  locales: { patch: "e".repeat(64) },
}

const baseFileHashes = [{ path: "Cargo.lock", mode: 0o644, sha256: "f".repeat(64) }] as const

function computeKey(
  overrides: {
    root?: string
    env?: NodeJS.ProcessEnv
    workflowText?: string
    buildFamilyActionText?: string
    toolchains?: CoreutilsStagedKeyToolchains
    fileHashes?: readonly {
      readonly path: string
      readonly mode: number
      readonly sha256: string
    }[]
  } = {},
) {
  return coreutilsStagedCacheKey({
    root: overrides.root ?? workspaceRoot,
    env: overrides.env ?? baseEnv,
    workflowText: overrides.workflowText ?? baseWorkflow,
    buildFamilyActionText: overrides.buildFamilyActionText ?? baseBuildAction,
    toolchains: overrides.toolchains ?? baseToolchains,
    fileHashes: overrides.fileHashes ?? baseFileHashes,
  })
}

function createLiveRepoFixture(scratch: string) {
  const repo = resolve(scratch, "repo")
  mkdirSync(resolve(repo, ".github/workflows"), { recursive: true })
  mkdirSync(resolve(repo, ".github/actions/build-family"), { recursive: true })
  copyFileSync(workflowPath, resolve(repo, ".github/workflows/ci.yml"))
  copyFileSync(buildActionPath, resolve(repo, ".github/actions/build-family/action.yml"))
  copyFileSync(
    resolve(workspaceRoot, "waffle-sdk.lock.json"),
    resolve(repo, "waffle-sdk.lock.json"),
  )

  const fakeSdk = resolve(scratch, "wasi-sdk")
  mkdirSync(resolve(fakeSdk, "bin"), { recursive: true })
  writeFileSync(resolve(fakeSdk, "VERSION"), pinnedSdkVersion)
  writeFileSync(resolve(fakeSdk, "bin/clang"), "clang-bytes", { mode: 0o755 })
  writeFileSync(resolve(fakeSdk, "bin/wasm-ld"), "lld-bytes")

  const fakeWasmOpt = resolve(scratch, "wasm-opt")
  writeFileSync(fakeWasmOpt, '#!/bin/sh\necho "wasm-opt version 133 (version_133)"\n')
  chmodSync(fakeWasmOpt, 0o755)

  const cargoHome = resolve(scratch, "home-parent/my-cargo-home")
  mkdirSync(cargoHome, { recursive: true })

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    ImageOS: "ubuntu24",
    ImageVersion: "test",
    WASI_SDK_PATH: fakeSdk,
    WASM_OPT: fakeWasmOpt,
    CARGO_HOME: cargoHome,
  }
  return { repo, fakeSdk, cargoHome, env }
}

test("coreutils staged cache key forces a miss on producer, toolchain, env, and checkout changes", () => {
  const baseline = computeKey()
  expect(baseline.length).toBeLessThan(200)
  expect(baseline).toStartWith("Linux-X64-ubuntu24-20261201.1.0-coreutils-staged-v3-")

  const mutatedAction = baseBuildAction.replace(
    "scripts/build-family.ts",
    "scripts/build-family.ts --extra",
  )
  expect(mutatedAction).not.toBe(baseBuildAction)
  expect(computeKey({ buildFamilyActionText: mutatedAction })).not.toBe(baseline)

  expect(coreutilsStagedTrackedInputPaths).toContain(".github/actions/wasi-libc-cache")
  expect(coreutilsStagedTrackedInputPaths).toContain("waffle-sdk.lock.json")

  expect(
    computeKey({
      toolchains: {
        ...baseToolchains,
        node: { ...baseToolchains.node, brotli: "1.2.0" },
      },
    }),
  ).not.toBe(baseline)

  expect(
    computeKey({
      env: { ...baseEnv, CARGO_PROFILE_RELEASE_OPT_LEVEL: "0" },
    }),
  ).not.toBe(baseline)
  expect(
    computeKey({
      env: { ...baseEnv, RUSTC: "/custom/rustc" },
    }),
  ).not.toBe(baseline)

  const otherRoot = mkdtempSync(resolve(tmpdir(), "waffle-coreutils-root-"))
  try {
    copyFileSync(
      resolve(workspaceRoot, "waffle-sdk.lock.json"),
      resolve(otherRoot, "waffle-sdk.lock.json"),
    )
    expect(computeKey({ root: otherRoot })).not.toBe(baseline)
  } finally {
    rmSync(otherRoot, { recursive: true, force: true })
  }
})

test("a change to either compiled notices file changes the key", () => {
  const repo = mkdtempSync(resolve(tmpdir(), "waffle-coreutils-inputs-"))
  const notices = "packages/coreutils/compiled-notices.txt"
  const sources = "packages/coreutils/compiled-sources.json"
  try {
    mkdirSync(resolve(repo, "packages/coreutils"), { recursive: true })
    copyFileSync(
      resolve(workspaceRoot, "waffle-sdk.lock.json"),
      resolve(repo, "waffle-sdk.lock.json"),
    )
    for (const path of [notices, sources]) writeFileSync(resolve(repo, path), "recorded\n")
    execFileSync("git", ["init", "--quiet"], { cwd: repo })
    execFileSync("git", ["add", "."], { cwd: repo })
    const keyWith = () =>
      computeKey({
        root: repo,
        fileHashes: hashTrackedInputs(repo, coreutilsStagedTrackedInputPaths, "Coreutils"),
      })
    const baseline = keyWith()
    writeFileSync(resolve(repo, notices), "changed\n")
    const withNotices = keyWith()
    expect(withNotices).not.toBe(baseline)
    writeFileSync(resolve(repo, sources), "changed\n")
    expect(keyWith()).not.toBe(withNotices)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test("live key follows Cargo config precedence, env overrides, and WASI SDK mutations", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-live-key-"))
  try {
    const { repo, fakeSdk, cargoHome, env } = createLiveRepoFixture(scratch)
    const keyFor = (extraEnv: NodeJS.ProcessEnv = {}) =>
      coreutilsStagedCacheKey({
        root: repo,
        env: { ...env, ...extraEnv },
        fileHashes: baseFileHashes,
      })

    const writeShim = (path: string, tag: string) => {
      mkdirSync(resolve(path, ".."), { recursive: true })
      writeFileSync(path, `#!/bin/sh\n# ${tag}\nexec rustc "$@"\n`)
      chmodSync(path, 0o755)
    }

    const baseline = keyFor()

    const envShim = resolve(scratch, "env-rustc-shim.sh")
    writeShim(envShim, "env-v1")
    const envShimKey1 = keyFor({ CARGO_BUILD_RUSTC: envShim })
    expect(envShimKey1).not.toBe(baseline)
    writeShim(envShim, "env-v2")
    expect(keyFor({ CARGO_BUILD_RUSTC: envShim })).not.toBe(envShimKey1)

    const beforeLinker = keyFor()
    writeFileSync(resolve(fakeSdk, "bin/wasm-ld"), "lld-bytes-v2")
    expect(keyFor()).not.toBe(beforeLinker)

    const envBlock = '[env]\nFOO_DIR = { value = "sub", relative = true }\n'
    writeFileSync(resolve(cargoHome, "config.toml"), envBlock)
    const fromHomeOrigin = keyFor()
    rmSync(resolve(cargoHome, "config.toml"))
    mkdirSync(resolve(repo, ".cargo"), { recursive: true })
    writeFileSync(resolve(repo, ".cargo/config.toml"), envBlock)
    expect(keyFor()).not.toBe(fromHomeOrigin)
    rmSync(resolve(repo, ".cargo"), { recursive: true, force: true })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 60_000)

test("hashDirectoryTree detects changes to bin/wasm-ld even when VERSION and clang are unchanged", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-sdk-tree-"))
  try {
    const sdk = resolve(scratch, "wasi-sdk")
    mkdirSync(resolve(sdk, "bin"), { recursive: true })
    writeFileSync(resolve(sdk, "VERSION"), "35.0+m\n")
    writeFileSync(resolve(sdk, "bin/clang"), "clang-bytes")
    writeFileSync(resolve(sdk, "bin/lld"), "lld-v1")
    symlinkSync("lld", resolve(sdk, "bin/wasm-ld"))

    const before = hashDirectoryTree(sdk)
    writeFileSync(resolve(sdk, "bin/lld"), "lld-v2")
    const afterLldEdit = hashDirectoryTree(sdk)
    expect(afterLldEdit).not.toBe(before)

    const externalLinker = resolve(scratch, "external-ld")
    writeFileSync(externalLinker, "ext-v1")
    rmSync(resolve(sdk, "bin/wasm-ld"))
    symlinkSync(externalLinker, resolve(sdk, "bin/wasm-ld"))
    const withExternal = hashDirectoryTree(sdk)
    expect(withExternal).not.toBe(afterLldEdit)

    writeFileSync(externalLinker, "ext-v2")
    expect(hashDirectoryTree(sdk)).not.toBe(withExternal)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("extractCoreutilsProducerRecipe captures build-family recipe and action anchors", () => {
  const recipe = extractCoreutilsProducerRecipe(baseWorkflow, baseBuildAction)
  expect(recipe.buildFamilyActionRuns).not.toBeNull()
})
