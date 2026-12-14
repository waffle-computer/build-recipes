import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  populateProgramSnapshot,
  restoreProgramSnapshot,
  verifyProgramSnapshot,
} from "./program-staged-cache.ts"
import {
  programStagedCacheKey,
  stagedProgramFamilies,
  type FamilyStagedKeyToolchains,
} from "./program-staged-cache-key.ts"
import {
  readCacheFileSafe,
  readCommittedSdkLock,
  sha256Hex,
  writeCacheFileAtomic,
} from "./runtime-bootstrap.ts"
import {
  createPinnedWafflifyPreparation,
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
} from "./wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const SDK_CACHE_DIR = join(REPO_ROOT, ".waffle-cache", "sdk")

const MOCK_WORKFLOW = `
name: CI
jobs:
  build-family:
    runs-on: ubuntu-24.04
    steps:
      - uses: ./.github/actions/setup-tools
      - uses: ./.github/actions/program-sdk
      - uses: ./.github/actions/program-optimizer
      - uses: ./.github/actions/wasi-libc-cache
`

const MOCK_TOOLCHAINS: FamilyStagedKeyToolchains = {
  node: { version: "v24.0.0", zlib: "1.3", brotli: "1.1", binarySha256: "a".repeat(64) },
  bun: { version: "1.4.4", revision: "rev1" },
  wasiSdk: { identity: "id1", version: "34.0", treeSha256: "b".repeat(64) },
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

describe("staged program cache keys and snapshots", () => {
  test("covers all 10 non-coreutils families including grep and python and invalidates on env, tool, or input drift", () => {
    expect(stagedProgramFamilies).toContain("grep")
    expect(stagedProgramFamilies).toContain("python")
    expect(stagedProgramFamilies.length).toBe(10)

    const baseKey = programStagedCacheKey("grep", {
      root: REPO_ROOT,
      env: MOCK_ENV,
      workflowText: MOCK_WORKFLOW,
      toolchains: MOCK_TOOLCHAINS,
      fileHashes: [{ path: "packages/grep/build-recipe.json", sha256: "1".repeat(64) }],
    })
    const sameKey = programStagedCacheKey("grep", {
      root: REPO_ROOT,
      env: MOCK_ENV,
      workflowText: MOCK_WORKFLOW,
      toolchains: MOCK_TOOLCHAINS,
      fileHashes: [{ path: "packages/grep/build-recipe.json", sha256: "1".repeat(64) }],
    })
    expect(baseKey).toBe(sameKey)

    const changedFileKey = programStagedCacheKey("grep", {
      root: REPO_ROOT,
      env: MOCK_ENV,
      workflowText: MOCK_WORKFLOW,
      toolchains: MOCK_TOOLCHAINS,
      fileHashes: [{ path: "packages/grep/build-recipe.json", sha256: "2".repeat(64) }],
    })
    expect(changedFileKey).not.toBe(baseKey)

    const changedEnvKey = programStagedCacheKey("grep", {
      root: REPO_ROOT,
      env: { ...MOCK_ENV, CFLAGS: "-O3" },
      workflowText: MOCK_WORKFLOW,
      toolchains: MOCK_TOOLCHAINS,
      fileHashes: [{ path: "packages/grep/build-recipe.json", sha256: "1".repeat(64) }],
    })
    expect(changedEnvKey).not.toBe(baseKey)

    const changedToolKey = programStagedCacheKey("grep", {
      root: REPO_ROOT,
      env: MOCK_ENV,
      workflowText: MOCK_WORKFLOW,
      toolchains: {
        ...MOCK_TOOLCHAINS,
        wasmOpt: { ...MOCK_TOOLCHAINS.wasmOpt, binarySha256: "d".repeat(64) },
      },
      fileHashes: [{ path: "packages/grep/build-recipe.json", sha256: "1".repeat(64) }],
    })
    expect(changedToolKey).not.toBe(baseKey)
  })

  test("populates, verifies, and restores a standalone snapshot and rejects tampered, partial, overlapping, or symlinked snapshots", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR })
    const scratch = mkdtempSync(join(tmpdir(), "waffle-staged-cache-test-"))
    try {
      const optimizerExecutable = await resolvePinnedOptimizer(sdk, scratch)
      const nativePrep = createPinnedWafflifyPreparation(resolved.executablePath, sdk.tooling, {
        expectedBinarySha256: resolved.binarySha256,
      })

      const fakeRoot = join(scratch, "workspace")
      const pkgRoot = join(fakeRoot, "packages", "grep")
      const rawDir = join(fakeRoot, ".build", "grep", "wasm32-wasip1", "release")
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
        {
          optimizerExecutable,
          prepare: nativePrep,
          emitReferences: false,
        },
      )
      writeFileSync(
        join(pkgRoot, "package-artifacts.json"),
        JSON.stringify({
          files: ["dist/grep.wasm", "dist/grep-program.json", "dist/THIRD_PARTY_NOTICES.txt"],
        }),
      )

      const snapshotDir = join(scratch, "snapshot")
      const snapshotOptions = {
        root: fakeRoot,
        pkgRoot,
        rawDir,
        verifier: () => {},
      }

      // Cold populate -> verifies in-place.
      const populated = populateProgramSnapshot("grep", snapshotDir, snapshotOptions)
      expect(populated.length).toBe(4)

      // Overlapping snapshot path inside pkgRoot must be rejected.
      expect(() =>
        populateProgramSnapshot("grep", join(pkgRoot, "bad-snap"), snapshotOptions),
      ).toThrow(/must be disjoint/)

      // Clean warm restore after deleting workspace outputs reproduces exact bytes.
      const expectedWasmBytes = readFileSync(stagedPath)
      rmSync(rawDir, { recursive: true, force: true })
      rmSync(distDir, { recursive: true, force: true })
      restoreProgramSnapshot("grep", snapshotDir, snapshotOptions)
      expect(readFileSync(stagedPath).equals(expectedWasmBytes)).toBe(true)

      // Symlinked snapshot directory is rejected.
      const linkedSnap = join(scratch, "linked-snap")
      symlinkSync(snapshotDir, linkedSnap)
      expect(() => verifyProgramSnapshot("grep", linkedSnap, snapshotOptions)).toThrow(
        /symlinked path/,
      )

      // Tampered raw guest is rejected.
      const rawBackup = readFileSync(join(snapshotDir, "raw", "grep.wasm"))
      writeFileSync(join(snapshotDir, "raw", "grep.wasm"), Buffer.from("corrupted-raw"))
      expect(() => verifyProgramSnapshot("grep", snapshotDir, snapshotOptions)).toThrow(
        /does not match staged receipt input/,
      )
      writeFileSync(join(snapshotDir, "raw", "grep.wasm"), rawBackup)

      // Partial snapshot missing a companion is rejected.
      rmSync(join(snapshotDir, "dist", "grep.wasm.br"))
      expect(() => verifyProgramSnapshot("grep", snapshotDir, snapshotOptions)).toThrow(
        /inventory mismatch/,
      )
    } finally {
      resolved.dispose()
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)
})
