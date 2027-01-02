import { describe, expect, setDefaultTimeout, test } from "bun:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { WASI_THREADS_TARGET, wasiTarget } from "@waffle-os/runtime/tooling"
import {
  coreutilsStagedCacheKey,
  coreutilsStagedTrackedInputPaths,
} from "../../packages/coreutils/scripts/staged-cache-key.ts"
import { hashTrackedInputs } from "./primitives.ts"
import {
  populateProgramSnapshot,
  restoreProgramSnapshot,
  verifyProgramSnapshot,
} from "./program-cache.ts"
import {
  familyKeyPaths,
  familyKeySpecs,
  programStagedCacheKey,
  stagedProgramFamilies,
  type FamilyStagedKeyToolchains,
} from "./program-key.ts"
import { stageThreadedFixture, stageThreadedForkFixture } from "../threads/threaded-fork-fixture.ts"
import { configFilename } from "../payloads/stock-config.ts"
import { CANONICAL_FAMILIES, FAMILY, STOCK_CONFIGS, usesRustSdk } from "../release-schema.ts"
import { configPayloadFixture } from "../payloads/config-fixture.ts"
import { namedWasiFixture } from "../program-symbols-fixture.ts"
import { copyTreeFile } from "./snapshot.ts"
import {
  readCacheFileSafe,
  readCommittedSdkLock,
  sha256Hex,
  writeCacheFileAtomic,
} from "../runtime-bootstrap.ts"
import {
  createPinnedProgramPreparation,
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
} from "../wafflify-cli.ts"

/** The tests start other processes, which can take seconds on a busy machine. */
setDefaultTimeout(60_000)

const REPO_ROOT = resolve(import.meta.dirname, "../..")
const SDK_CACHE_DIR = join(REPO_ROOT, ".waffle-cache", "sdk")

const MOCK_WORKFLOW = `
name: CI
jobs:
  build-family:
    runs-on: ubuntu-24.04
    defaults:
      run:
        working-directory: .
    steps:
      - uses: ./.github/actions/setup-tools
      - uses: ./.github/actions/program-sdk
      - uses: ./.github/actions/program-optimizer
      - uses: ./.github/actions/wasi-libc-cache
`

const MOCK_BUILD_FAMILY_ACTION = `
name: Build family
inputs:
  family:
    required: true
  mode:
    default: release
runs:
  using: composite
  steps:
    - shell: bash
      run: echo build
`

const MOCK_TOOLCHAINS: FamilyStagedKeyToolchains = {
  node: { version: "v24.0.0", zlib: "1.3", brotli: "1.1", binarySha256: "a".repeat(64) },
  bun: { version: "1.4.4", revision: "rev1" },
  wasiSdk: {
    identities: { [wasiTarget]: "id-ordinary", [WASI_THREADS_TARGET]: "id-threads" },
    version: "35.0+m",
    treeSha256: "b".repeat(64),
  },
  wasmOpt: {
    version: "wasm-opt version 133 (version_133)",
    binarySha256: "c".repeat(64),
    policy: "release",
    flags: ["-O2"],
    env: {},
    releaseEnv: {},
  },
}

const MOCK_ENV: NodeJS.ProcessEnv = {
  RUNNER_OS: "Linux",
  RUNNER_ARCH: "X64",
  ImageOS: "ubuntu24",
  ImageVersion: "20261201.1",
}

function minimalGuest(): Uint8Array {
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02,
    0x01, 0x00, 0x05, 0x05, 0x01, 0x01, 0x01, 0x80, 0x20, 0x07, 0x13, 0x02, 0x06, 0x6d, 0x65, 0x6d,
    0x6f, 0x72, 0x79, 0x02, 0x00, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, 0x0a, 0x04,
    0x01, 0x02, 0x00, 0x0b,
  ])
}

async function resolvePinnedOptimizer(
  sdk: Awaited<ReturnType<typeof verifyAndLoadInstalledSdk>>,
  scratchDir: string,
): Promise<string> {
  const expectedSha = sdk.tooling.programOptimizer.linuxX64Sha256
  const candidates = [
    process.env.WASM_OPT,
    "/work/cache/binaryen-version_133/binaryen-version_133/bin/wasm-opt",
  ]
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue
    if (sha256Hex(readFileSync(candidate)) === expectedSha) return candidate
  }
  const archiveName = sdk.tooling.programOptimizer.archive
  const archiveSha = sdk.tooling.programOptimizer.archiveSha256
  const archiveDir = join(SDK_CACHE_DIR, "archives")
  const cachedPath = join(archiveDir, `${archiveSha}-${archiveName}`)
  let archiveBytes = readCacheFileSafe(cachedPath)
  if (!archiveBytes) {
    const url = `https://github.com/WebAssembly/binaryen/releases/download/version_133/${archiveName}`
    const response = await sdk.tooling.releaseDownload(url, { expectedSha256: archiveSha })
    if (!response.ok) throw new Error(`Failed to download ${url}: HTTP ${response.status}`)
    archiveBytes = new Uint8Array(await response.arrayBuffer())
    writeCacheFileAtomic(archiveDir, `${archiveSha}-${archiveName}`, archiveBytes)
  }
  const archiveFile = join(scratchDir, archiveName)
  writeFileSync(archiveFile, archiveBytes)
  execFileSync("tar", ["-xzf", archiveFile, "-C", scratchDir, "binaryen-version_133/bin/wasm-opt"])
  return join(scratchDir, "binaryen-version_133", "bin", "wasm-opt")
}

function makeNthFailingCopy(failAt: number): (src: string, dst: string) => void {
  let copyCount = 0
  return (src, dst) => {
    copyCount += 1
    if (copyCount === failAt) throw new Error("simulated disk full during copy")
    copyTreeFile(src, dst)
  }
}

function makeCorruptingCopy(suffix: string): (src: string, dst: string) => void {
  return (src, dst) => {
    copyTreeFile(src, dst)
    if (dst.endsWith(suffix)) writeFileSync(dst, Buffer.from("corrupted-gz"))
  }
}

function makeFailingStagedRename(targetDir: string): (from: string, to: string) => void {
  return (from, to) => {
    if (to === targetDir && from.includes("restore-stage")) {
      throw new Error("simulated failure on staged-to-target rename")
    }
    renameSync(from, to)
  }
}

function makeFailingBackupRemove(): {
  readonly removeDir: (target: string) => void
  readonly didFail: () => boolean
} {
  let failed = false
  return {
    removeDir: (target) => {
      if (!failed && target.includes("restore-backup")) {
        failed = true
        throw new Error("simulated backup cleanup EBUSY")
      }
      rmSync(target, { recursive: true, force: true })
    },
    didFail: () => failed,
  }
}

describe("staged program cache keys and snapshots", () => {
  test("invalidates on job defaults, action input defaults, mode-only file changes, threaded sysroot drift, and env/tool changes", () => {
    expect(stagedProgramFamilies).toContain("bash")
    expect(stagedProgramFamilies).toContain(FAMILY.BINUTILS)
    expect(stagedProgramFamilies).toContain("dash")
    expect(stagedProgramFamilies).toContain("grep")
    expect(stagedProgramFamilies).toContain("hostctl")
    expect(stagedProgramFamilies).toContain("init")
    expect(stagedProgramFamilies).toContain("python")
    expect(stagedProgramFamilies).toContain(FAMILY.BTOP)
    expect(stagedProgramFamilies).toContain(FAMILY.FASTFETCH)
    expect(stagedProgramFamilies).toContain(FAMILY.FILE)
    expect(stagedProgramFamilies).toContain(FAMILY.GZIP)
    expect(stagedProgramFamilies).toContain(FAMILY.LIBARCHIVE)
    expect(stagedProgramFamilies).toContain(FAMILY.MAKE)
    expect(stagedProgramFamilies).toContain(FAMILY.PATCH)
    expect(stagedProgramFamilies).toContain(FAMILY.SED)
    expect(stagedProgramFamilies).toContain(FAMILY.SQLITE3)
    // Coreutils has a staged cache of its own.
    assert.deepEqual(
      stagedProgramFamilies,
      CANONICAL_FAMILIES.filter((item) => item !== FAMILY.COREUTILS),
    )

    const baseOpts = {
      root: REPO_ROOT,
      env: MOCK_ENV,
      workflowText: MOCK_WORKFLOW,
      buildFamilyActionText: MOCK_BUILD_FAMILY_ACTION,
      toolchains: MOCK_TOOLCHAINS,
      fileHashes: [
        { path: "packages/ripgrep/build-recipe.json", mode: 0o644, sha256: "1".repeat(64) },
      ],
    }
    const baseKey = programStagedCacheKey("ripgrep", baseOpts)
    expect(programStagedCacheKey("ripgrep", baseOpts)).toBe(baseKey)

    // Changing only build-family.defaults.run.working-directory must change the key.
    const changedJobDefaultsKey = programStagedCacheKey("ripgrep", {
      ...baseOpts,
      workflowText: MOCK_WORKFLOW.replace("working-directory: .", "working-directory: packages"),
    })
    expect(changedJobDefaultsKey).not.toBe(baseKey)

    // Changing only action input defaults must change the key.
    const changedActionDefaultKey = programStagedCacheKey("ripgrep", {
      ...baseOpts,
      buildFamilyActionText: MOCK_BUILD_FAMILY_ACTION.replace("default: release", "default: debug"),
    })
    expect(changedActionDefaultKey).not.toBe(baseKey)

    // Mode-only file change (0644 -> 0755) must change the key.
    const changedModeKey = programStagedCacheKey("ripgrep", {
      ...baseOpts,
      fileHashes: [
        { path: "packages/ripgrep/build-recipe.json", mode: 0o755, sha256: "1".repeat(64) },
      ],
    })
    expect(changedModeKey).not.toBe(baseKey)

    // Threaded sysroot identity drift must change the key.
    const changedThreadsSysrootKey = programStagedCacheKey("ripgrep", {
      ...baseOpts,
      toolchains: {
        ...MOCK_TOOLCHAINS,
        wasiSdk: {
          ...MOCK_TOOLCHAINS.wasiSdk,
          identities: { [wasiTarget]: "id-ordinary", [WASI_THREADS_TARGET]: "id-threads-v2" },
        },
      },
    })
    expect(changedThreadsSysrootKey).not.toBe(baseKey)

    // Build env drift must change the key.
    const changedEnvKey = programStagedCacheKey("ripgrep", {
      ...baseOpts,
      env: { ...MOCK_ENV, CFLAGS: "-O3" },
    })
    expect(changedEnvKey).not.toBe(baseKey)

    // Both generic and coreutils staged keys must track scripts/build-family.ts and invalidate when it changes.
    for (const family of stagedProgramFamilies) {
      expect(familyKeySpecs[family].trackedInputPaths).toContain("scripts/build-family.ts")
    }
    expect(coreutilsStagedTrackedInputPaths).toContain("scripts/build-family.ts")

    const producerBaseHashes = [
      { path: "scripts/build-family.ts", mode: 0o644, sha256: "2".repeat(64) },
    ]
    const producerChangedHashes = [
      { path: "scripts/build-family.ts", mode: 0o644, sha256: "3".repeat(64) },
    ]
    expect(
      programStagedCacheKey("ripgrep", { ...baseOpts, fileHashes: producerChangedHashes }),
    ).not.toBe(programStagedCacheKey("ripgrep", { ...baseOpts, fileHashes: producerBaseHashes }))
    const coreutilsToolchains = {
      ...MOCK_TOOLCHAINS,
      compiler: {
        command: "rustc",
        version: "rustc 1.98.1",
        sysroot: "/sysroot",
        binarySha256: "d".repeat(64),
        sysrootBinarySha256: "d".repeat(64),
        wrapper: null,
        workspaceWrapper: null,
      },
      cargo: {
        command: "cargo",
        version: "cargo 1.98.1",
        binarySha256: "e".repeat(64),
        effectiveConfig: {},
      },
      clearOracle: { version: "6.6" },
      locales: [{ path: "tools/program-locales/prepare.ts", sha256: "f".repeat(64) }],
    }
    expect(
      coreutilsStagedCacheKey({
        root: REPO_ROOT,
        env: MOCK_ENV,
        workflowText: MOCK_WORKFLOW,
        buildFamilyActionText: MOCK_BUILD_FAMILY_ACTION,
        toolchains: coreutilsToolchains,
        fileHashes: producerChangedHashes,
      }),
    ).not.toBe(
      coreutilsStagedCacheKey({
        root: REPO_ROOT,
        env: MOCK_ENV,
        workflowText: MOCK_WORKFLOW,
        buildFamilyActionText: MOCK_BUILD_FAMILY_ACTION,
        toolchains: coreutilsToolchains,
        fileHashes: producerBaseHashes,
      }),
    )
  })

  test("btop keys the threaded C++ toolchain, source lock and stock configuration", () => {
    const spec = familyKeySpecs[FAMILY.BTOP]
    expect(spec.targets).toEqual([WASI_THREADS_TARGET])
    expect(spec.cpp).toBe(true)
    expect(spec.needsCmakeNinja).toBe(true)
    const files = hashTrackedInputs(REPO_ROOT, spec.trackedInputPaths, spec.family)
    const options = { env: MOCK_ENV, toolchains: MOCK_TOOLCHAINS, fileHashes: files }
    const key = programStagedCacheKey(spec.family, options)
    for (const path of [
      "packages/btop/sources.lock.json",
      "packages/btop/config/btop.conf",
      "tools/pinned-source.ts",
    ]) {
      const fileHashes = files.map((file) =>
        file.path === path ? { ...file, sha256: "0".repeat(64) } : file,
      )
      expect(programStagedCacheKey(spec.family, { ...options, fileHashes })).not.toBe(key)
    }
    const env = { ...MOCK_ENV, CXXFLAGS: "-O3" }
    expect(programStagedCacheKey(spec.family, { ...options, env })).not.toBe(key)
  })

  test.each(stagedProgramFamilies.filter(usesRustSdk))(
    "each file that decides how the Rust SDK builds %s changes its key",
    (family) => {
      const files = hashTrackedInputs(REPO_ROOT, familyKeyPaths(family), family)
      const options = { env: MOCK_ENV, toolchains: MOCK_TOOLCHAINS, fileHashes: files }
      const key = programStagedCacheKey(family, options)
      for (const path of [
        "tools/offline/rust-sdk.ts",
        "tools/linked-artifacts.ts",
        "tools/release-schema.ts",
        `packages/${family}/Cargo.lock`,
      ]) {
        const fileHashes = files.map((file) =>
          file.path === path ? { ...file, sha256: "0".repeat(64) } : file,
        )
        expect(programStagedCacheKey(family, { ...options, fileHashes }), path).not.toBe(key)
      }
    },
  )

  test("a new Python driver archive changes the Python key, even when python3 reports the same version", () => {
    const driver = ".github/actions/python-driver/action.yml"
    const tracked = hashTrackedInputs(REPO_ROOT, familyKeySpecs.python.trackedInputPaths, "python")
    expect(tracked.map((file) => file.path)).toContain(driver)

    const key = (fileHashes: typeof tracked) =>
      programStagedCacheKey("python", {
        root: REPO_ROOT,
        env: MOCK_ENV,
        workflowText: MOCK_WORKFLOW,
        buildFamilyActionText: MOCK_BUILD_FAMILY_ACTION,
        toolchains: MOCK_TOOLCHAINS,
        fileHashes,
      })
    const repinned = tracked.map((file) =>
      file.path === driver ? { ...file, sha256: "0".repeat(64) } : file,
    )
    expect(key(repinned)).not.toBe(key(tracked))
  })

  test("populates, verifies, and atomically restores snapshots while preserving prior good outputs on copy failure or symlinked parent", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR })
    const scratch = mkdtempSync(join(tmpdir(), "waffle-staged-cache-test-"))
    try {
      const optimizerExecutable = await resolvePinnedOptimizer(sdk, scratch)
      const nativePrep = await createPinnedProgramPreparation(
        resolved.executablePath,
        sdk.tooling,
        {
          expectedBinarySha256: resolved.binarySha256,
        },
      )

      const fakeRoot = join(scratch, "workspace")
      const pkgRoot = join(fakeRoot, "packages", "grep")
      const rawDir = join(pkgRoot, ".build")
      const distDir = join(pkgRoot, "dist")
      mkdirSync(rawDir, { recursive: true })
      mkdirSync(distDir, { recursive: true })

      const rawPath = join(rawDir, "grep.wasm")
      const stagedPath = join(distDir, "grep.wasm")
      writeFileSync(rawPath, minimalGuest())
      sdk.tooling.stageProgram(
        rawPath,
        stagedPath,
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        { optimizerExecutable, prepare: nativePrep("grep"), emitReferences: false },
      )
      writeFileSync(
        join(pkgRoot, "package-artifacts.json"),
        JSON.stringify({
          files: ["dist/grep.wasm", "dist/grep-program.json", "dist/THIRD_PARTY_NOTICES.txt"],
        }),
      )

      const snapshotDir = join(scratch, "snapshot")
      const snapshotOptions = { root: fakeRoot, pkgRoot, rawDir, verifier: () => {} }

      // Cold populate -> verifies in-place and promotes atomically.
      const populated = populateProgramSnapshot("grep", snapshotDir, snapshotOptions)
      expect(populated.length).toBe(4)

      // Mid-restore copy failure must leave existing workspace outputs completely intact.
      const priorGoodSentinel = join(distDir, "prior-good-sentinel.txt")
      writeFileSync(priorGoodSentinel, "keep-me")
      expect(() =>
        restoreProgramSnapshot("grep", snapshotDir, {
          ...snapshotOptions,
          copyFile: makeNthFailingCopy(2),
        }),
      ).toThrow(/simulated disk full during copy/)
      expect(readFileSync(priorGoodSentinel, "utf8")).toBe("keep-me")

      // Corrupted staged bytes during restore copy must fail pre-promotion verification before swap.
      expect(() =>
        restoreProgramSnapshot("grep", snapshotDir, {
          ...snapshotOptions,
          copyFile: makeCorruptingCopy("grep.wasm.gz"),
        }),
      ).toThrow()
      expect(readFileSync(priorGoodSentinel, "utf8")).toBe("keep-me")

      // Failure between backup rename and staged->target rename must restore moved originals!
      expect(() =>
        restoreProgramSnapshot("grep", snapshotDir, {
          ...snapshotOptions,
          renameDir: makeFailingStagedRename(distDir),
        }),
      ).toThrow(/simulated failure on staged-to-target rename/)
      expect(readFileSync(priorGoodSentinel, "utf8")).toBe("keep-me")
      expect(existsSync(join(rawDir, "grep.wasm"))).toBe(true)

      // Post-commit backup removal failure must report the cleanup error WITHOUT deleting committed outputs!
      const expectedWasmBytes = readFileSync(stagedPath)
      const backupFault = makeFailingBackupRemove()
      expect(() =>
        restoreProgramSnapshot("grep", snapshotDir, {
          ...snapshotOptions,
          removeDir: backupFault.removeDir,
        }),
      ).toThrow(/Committed staged outputs but failed to remove/)
      expect(backupFault.didFail()).toBe(true)
      expect(existsSync(priorGoodSentinel)).toBe(false)
      expect(readFileSync(stagedPath).equals(expectedWasmBytes)).toBe(true)
      expect(existsSync(join(rawDir, "grep.wasm"))).toBe(true)

      // Symlinked parent on populate must fail BEFORE touching existing snapshot.
      const linkedParent = join(scratch, "linked-parent")
      symlinkSync(scratch, linkedParent)
      expect(() =>
        populateProgramSnapshot("grep", join(linkedParent, "snapshot"), snapshotOptions),
      ).toThrow(/symlinked path/)
      expect(existsSync(join(snapshotDir, "dist", "grep.wasm"))).toBe(true)

      // Clean warm restore reproduces exact bytes and replaces stale files.
      rmSync(rawDir, { recursive: true, force: true })
      rmSync(distDir, { recursive: true, force: true })
      restoreProgramSnapshot("grep", snapshotDir, snapshotOptions)
      expect(readFileSync(stagedPath).equals(expectedWasmBytes)).toBe(true)

      // Overlapping snapshot path and symlinked snapshot directory are rejected.
      expect(() =>
        populateProgramSnapshot("grep", join(pkgRoot, "bad-snap"), snapshotOptions),
      ).toThrow(/must be disjoint/)
      const linkedSnap = join(scratch, "linked-snap")
      symlinkSync(snapshotDir, linkedSnap)
      expect(() => verifyProgramSnapshot("grep", linkedSnap, snapshotOptions)).toThrow(
        /symlinked path/,
      )

      // Tampered raw guest and partial snapshot are rejected.
      const rawBackup = readFileSync(join(snapshotDir, "raw", "grep.wasm"))
      writeFileSync(join(snapshotDir, "raw", "grep.wasm"), Buffer.from("corrupted-raw"))
      expect(() => verifyProgramSnapshot("grep", snapshotDir, snapshotOptions)).toThrow(
        /does not match staged receipt input/,
      )
      writeFileSync(join(snapshotDir, "raw", "grep.wasm"), rawBackup)

      rmSync(join(snapshotDir, "dist", "grep.wasm.br"))
      expect(() => verifyProgramSnapshot("grep", snapshotDir, snapshotOptions)).toThrow(
        /inventory mismatch/,
      )
    } finally {
      resolved.dispose()
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)

  test("Git snapshot binds the threaded link and rolls back all outputs on failed oracle promotion", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const cli = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR })
    const scratch = mkdtempSync(join(tmpdir(), "git-snapshot-"))
    try {
      const optimizer = await resolvePinnedOptimizer(sdk, scratch)
      const prepare = await createPinnedProgramPreparation(cli.executablePath, sdk.tooling)
      const root = join(scratch, "workspace")
      const pkg = join(root, "packages/git-wasi")
      const dist = join(pkg, "dist")
      const raw = join(root, ".build/git-wasi", WASI_THREADS_TARGET, "release")
      const native = join(pkg, ".build/native")
      for (const dir of [dist, raw, native]) mkdirSync(dir, { recursive: true })
      const rawPath = join(raw, "git.wasm")
      const output = join(dist, "git.wasm")
      const snapshot = join(scratch, "snapshot")
      expect(familyKeySpecs["git-wasi"].targets).toEqual([WASI_THREADS_TARGET])
      const options = {
        root,
        verifier: (_path: string, verification: unknown) => {
          expect(verification).toMatchObject({
            target: WASI_THREADS_TARGET,
            profile: "shared",
            forkProfile: "continuation",
          })
        },
      }
      writeFileSync(
        join(pkg, "package-artifacts.json"),
        JSON.stringify({
          files: [
            "dist/git.wasm",
            "dist/git-program.json",
            "dist/git.source.json",
            "dist/THIRD_PARTY_NOTICES.txt",
          ],
        }),
      )
      writeFileSync(join(native, "git"), "oracle", { mode: 0o755 })
      writeFileSync(
        join(native, "git.json"),
        JSON.stringify({ executableSha256: sha256Hex(Buffer.from("oracle")) }),
      )
      stageThreadedForkFixture(rawPath, output, prepare("git", []), optimizer)
      populateProgramSnapshot("git-wasi", snapshot, options)
      for (const dir of [dist, raw, native]) writeFileSync(join(dir, "prior"), "keep")
      expect(() =>
        restoreProgramSnapshot("git-wasi", snapshot, {
          ...options,
          renameDir: (src, dest) => {
            if (dest === native && src.includes("restore-stage"))
              throw new Error("promotion failed")
            renameSync(src, dest)
          },
        }),
      ).toThrow(/promotion failed/)
      for (const dir of [dist, raw, native])
        expect(readFileSync(join(dir, "prior"), "utf8")).toBe("keep")
      restoreProgramSnapshot("git-wasi", snapshot, options)
      expect(statSync(join(native, "git")).mode & 0o777).toBe(0o755)
      expect(existsSync(join(dist, "git.source.json"))).toBe(false)
      writeFileSync(join(snapshot, "native/git"), "changed")
      expect(() => verifyProgramSnapshot("git-wasi", snapshot, options)).toThrow(
        /native executable hash/,
      )
      writeFileSync(join(snapshot, "native/git"), "oracle")
      const stale = join(snapshot, "raw/git.wasm")
      writeFileSync(stale, minimalGuest())
      sdk.tooling.stageProgram(stale, join(snapshot, "dist/git.wasm"), {}, undefined, {
        prepare: prepare("git", []),
        optimizerExecutable: optimizer,
        emitReferences: false,
      })
      expect(() => restoreProgramSnapshot("git-wasi", snapshot, options)).toThrow(
        /supervised-thread/,
      )
    } finally {
      cli.dispose()
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60000)

  test("populates and restores multi-target ripgrep across ordinary and threads release directories", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR })
    const scratch = mkdtempSync(join(tmpdir(), "waffle-staged-ripgrep-test-"))
    try {
      const optimizerExecutable = await resolvePinnedOptimizer(sdk, scratch)
      const nativePrep = await createPinnedProgramPreparation(
        resolved.executablePath,
        sdk.tooling,
        {
          expectedBinarySha256: resolved.binarySha256,
        },
      )

      const fakeRoot = join(scratch, "workspace")
      const pkgRoot = join(fakeRoot, "packages", "ripgrep")
      const ordinaryDir = join(fakeRoot, ".build", "ripgrep", "wasm32-wasip1", "release")
      const threadsDir = join(fakeRoot, ".build", "ripgrep", "wasm32-wasip1-threads", "release")
      const distDir = join(pkgRoot, "dist")
      mkdirSync(ordinaryDir, { recursive: true })
      mkdirSync(threadsDir, { recursive: true })
      mkdirSync(distDir, { recursive: true })

      const rgRaw = join(ordinaryDir, "rg.wasm")
      const rgThreadsRaw = join(threadsDir, "rg.wasm")
      const rgOrdinaryBytes = namedWasiFixture(["_start", "rg_ordinary_entry"])
      const rgThreadsBytes = namedWasiFixture(["_start", "rg_threads_entry"])
      expect(Buffer.from(rgOrdinaryBytes).equals(Buffer.from(rgThreadsBytes))).toBe(false)
      writeFileSync(rgRaw, rgOrdinaryBytes)
      writeFileSync(rgThreadsRaw, rgThreadsBytes)
      sdk.tooling.stageProgram(
        rgRaw,
        join(distDir, "rg.wasm"),
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        { optimizerExecutable, prepare: nativePrep("rg"), emitReferences: false },
      )
      sdk.tooling.stageProgram(
        rgThreadsRaw,
        join(distDir, "rg-threads.wasm"),
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        { optimizerExecutable, prepare: nativePrep("rg-threads"), emitReferences: false },
      )
      writeFileSync(
        join(pkgRoot, "package-artifacts.json"),
        JSON.stringify({
          files: [
            "dist/rg.wasm",
            "dist/rg-program.json",
            "dist/rg-threads.wasm",
            "dist/rg-threads-program.json",
            "dist/rg.NOTICES.txt",
          ],
        }),
      )

      const snapshotDir = join(scratch, "ripgrep-snapshot")
      const snapshotOptions = { root: fakeRoot, verifier: () => {} }
      const expectedRgBytes = readFileSync(join(distDir, "rg.wasm"))
      const expectedThreadsBytes = readFileSync(join(distDir, "rg-threads.wasm"))

      const populated = populateProgramSnapshot("ripgrep", snapshotDir, snapshotOptions)
      expect(populated.length).toBe(8)
      expect(existsSync(join(snapshotDir, "raw", "rg.wasm"))).toBe(true)
      expect(existsSync(join(snapshotDir, "raw", "rg-threads.wasm"))).toBe(true)

      // Clean workspace and restore both targets atomically.
      rmSync(ordinaryDir, { recursive: true, force: true })
      rmSync(threadsDir, { recursive: true, force: true })
      rmSync(distDir, { recursive: true, force: true })
      restoreProgramSnapshot("ripgrep", snapshotDir, snapshotOptions)

      expect(existsSync(rgRaw)).toBe(true)
      expect(existsSync(rgThreadsRaw)).toBe(true)
      expect(readFileSync(rgRaw).equals(Buffer.from(rgOrdinaryBytes))).toBe(true)
      expect(readFileSync(rgThreadsRaw).equals(Buffer.from(rgThreadsBytes))).toBe(true)
      expect(readFileSync(join(distDir, "rg.wasm")).equals(expectedRgBytes)).toBe(true)
      expect(readFileSync(join(distDir, "rg-threads.wasm")).equals(expectedThreadsBytes)).toBe(true)
    } finally {
      resolved.dispose()
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)
})

test("btop restores its threaded raw link and stock payload together, leaving notices to regenerate", async () => {
  const lock = readCommittedSdkLock(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
  const scratch = mkdtempSync(join(tmpdir(), "btop-snapshot-"))
  try {
    const optimizer = await resolvePinnedOptimizer(sdk, scratch)
    const root = join(scratch, "workspace")
    const pkg = join(root, "packages/btop")
    const raw = join(pkg, ".build/btop.wasm")
    const dist = join(pkg, "dist")
    const snapshot = join(scratch, "snapshot")
    mkdirSync(join(pkg, ".build"), { recursive: true })
    mkdirSync(dist)
    for (const file of ["package-artifacts.json", STOCK_CONFIGS[FAMILY.BTOP].source]) {
      copyTreeFile(join(REPO_ROOT, "packages/btop", file), join(pkg, file))
    }
    const { bytes: archive } = configPayloadFixture(root, FAMILY.BTOP)
    const payload = join(dist, configFilename(FAMILY.BTOP))
    writeFileSync(payload, archive)
    writeFileSync(join(dist, "btop.sizes.json"), "{}")
    const cli = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR })
    try {
      const prepare = await createPinnedProgramPreparation(cli.executablePath, sdk.tooling)
      stageThreadedFixture(raw, join(dist, "btop.wasm"), prepare("btop"), optimizer)
    } finally {
      cli.dispose()
    }
    const options = {
      root,
      verifier: (_path: string, verification: unknown) => {
        expect(verification).toMatchObject({ target: WASI_THREADS_TARGET, threadMaximumPages: 512 })
        expect(verification).not.toHaveProperty("forkProfile")
      },
    }
    const original = readFileSync(raw)
    populateProgramSnapshot(FAMILY.BTOP, snapshot, options)
    writeFileSync(raw, "prior")
    writeFileSync(payload, "prior")
    expect(() =>
      restoreProgramSnapshot(FAMILY.BTOP, snapshot, {
        ...options,
        copyFile: makeCorruptingCopy(configFilename(FAMILY.BTOP)),
      }),
    ).toThrow()
    expect(readFileSync(raw, "utf8")).toBe("prior")
    expect(readFileSync(payload, "utf8")).toBe("prior")
    restoreProgramSnapshot(FAMILY.BTOP, snapshot, options)
    expect(readFileSync(raw)).toEqual(original)
    expect(readFileSync(payload).equals(archive)).toBe(true)
    expect(existsSync(join(dist, "THIRD_PARTY_NOTICES.txt"))).toBe(false)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 60_000)
