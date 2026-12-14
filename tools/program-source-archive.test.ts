import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  WASI_THREADS_TARGET,
  wasiSysrootOutputs,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import type { PackageSpdxClosure } from "./program-license-closure.ts"
import { LICENSE_CATEGORY, LICENSE_POLICY } from "./program-spdx.ts"
import {
  buildCorrespondingSourceArchive,
  prepareExtractedOfflineBuild,
  requiredTargetsForFamily,
  verifyReconstructedPathSet,
} from "./program-source-archive.ts"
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

function createFixtureGitRepo(scratch: string): {
  readonly repoDir: string
  readonly commit: string
  readonly tree: string
} {
  const repoDir = join(scratch, "fixture-repo")
  mkdirSync(join(repoDir, "packages", "ripgrep"), { recursive: true })
  mkdirSync(join(repoDir, "scripts"), { recursive: true })
  writeFileSync(join(repoDir, "waffle-sdk.lock.json"), "{}\n")
  writeFileSync(join(repoDir, "packages", "ripgrep", "build-recipe.json"), '{"name":"ripgrep"}\n')
  const cacheScript = join(repoDir, "scripts", "with-build-cache.sh")
  writeFileSync(cacheScript, "#!/usr/bin/env bash\nexit 0\n")
  chmodSync(cacheScript, 0o755)

  execFileSync("git", ["init", "-q"], { cwd: repoDir })
  execFileSync("git", ["config", "user.email", "ci@example.com"], { cwd: repoDir })
  execFileSync("git", ["config", "user.name", "CI"], { cwd: repoDir })
  execFileSync("git", ["add", "-A"], { cwd: repoDir })
  execFileSync("git", ["commit", "-q", "-m", "fixture"], { cwd: repoDir })
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim()
  const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim()
  return { repoDir, commit, tree }
}

function makeMockSysrootTarGz(
  sdk: Awaited<ReturnType<typeof verifyAndLoadInstalledSdk>>,
  target: WasiTarget,
): Buffer {
  const outputs = wasiSysrootOutputs(target)
  return sdk.tooling.createDeterministicTarGz(
    outputs.map((relPath) => ({
      path: relPath,
      bytes: Buffer.from(`sysroot-${target}-${relPath}`),
      mode: 0o644,
    })),
  )
}

function buildSpdxFixture(
  publicArtifact: { readonly path: string; readonly bytes: number; readonly sha256: string },
  componentVersion = "1.0.0",
): PackageSpdxClosure {
  return {
    schema: "waffle-spdx-closure/1",
    policy: LICENSE_POLICY.PERMISSIVE,
    inBaseClosure: true,
    declaredSpdx: "MIT",
    selectedBranches: ["MIT"],
    effectiveSpdx: "MIT",
    category: LICENSE_CATEGORY.PERMISSIVE,
    licenseTexts: [],
    components: [
      {
        name: "ripgrep",
        version: componentVersion,
        role: "package",
        source: null,
        declaredSpdx: "MIT",
        selectedBranches: ["MIT"],
        effectiveSpdx: "MIT",
        category: LICENSE_CATEGORY.PERMISSIVE,
        licenseTexts: [],
      },
    ],
    artifacts: [
      {
        path: publicArtifact.path,
        bytes: publicArtifact.bytes,
        sha256: publicArtifact.sha256,
        effectiveSpdx: "MIT",
        selectedBranches: ["MIT"],
        category: LICENSE_CATEGORY.PERMISSIVE,
        componentCount: 1,
      },
    ],
  }
}

describe("corresponding source archives and offline replay", () => {
  test("verifies tagged Git trees, modes, SPDX closure binding, strict sysroot pin & outputs, and archived CLI/Wasm replay", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR })
    const scratch = mkdtempSync(join(tmpdir(), "waffle-source-archive-test-"))
    try {
      expect(requiredTargetsForFamily("ripgrep")).toEqual([wasiTarget, WASI_THREADS_TARGET])
      expect(requiredTargetsForFamily("awk")).toEqual([wasiTarget])

      const wafflifyArchiveBytes = readFileSync(
        join(SDK_CACHE_DIR, "archives", `${lock.wafflify.sha256}-${lock.wafflify.filename}`),
      )
      const { repoDir, commit, tree } = createFixtureGitRepo(scratch)
      const optimizerExecutable = await resolvePinnedOptimizer(sdk, scratch)
      const nativePrep = createPinnedWafflifyPreparation(resolved.executablePath, sdk.tooling, {
        expectedBinarySha256: resolved.binarySha256,
      })

      // Stage a real guest so offline replay validates actual program input & derivation receipt.
      const rawGuestPath = join(scratch, "rg-raw.wasm")
      const stagedGuestPath = join(scratch, "rg.wasm")
      writeFileSync(rawGuestPath, minimalGuest())
      sdk.tooling.stageProgram(
        rawGuestPath,
        stagedGuestPath,
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        { optimizerExecutable, prepare: nativePrep, emitReferences: false },
      )
      const stagedBytes = readFileSync(stagedGuestPath)
      const stagedDerivation: unknown = JSON.parse(
        readFileSync(join(scratch, "rg-program.json"), "utf8"),
      )
      sdk.tooling.validatePreparedProgram(stagedDerivation, stagedBytes)
      const publicArtifact = {
        path: "rg.wasm",
        filename: "rg.wasm",
        bytes: stagedBytes.byteLength,
        sha256: sha256Hex(stagedBytes),
        mediaType: "application/wasm",
      }
      const spdxV1 = buildSpdxFixture(publicArtifact, "1.0.0")
      const spdxV2 = buildSpdxFixture(publicArtifact, "1.0.1")

      // Dirty working tree modification must NOT affect the tagged-tree archive bytes.
      writeFileSync(join(repoDir, "waffle-sdk.lock.json"), '{"dirty":true}\n')

      // Rejects arbitrary sourceTree, nonexistent family tree, and extraEntries collision.
      expect(() =>
        buildCorrespondingSourceArchive({
          repoRoot: repoDir,
          family: "ripgrep",
          assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.32/",
          sourceCommit: commit,
          sourceTree: "0".repeat(40),
          lock,
          runtimeTarballBytes: sdk.tarball.archiveBytes,
          wafflifyArchiveBytes,
          spdx: spdxV1,
          publicArtifacts: [publicArtifact],
          trackedPaths: ["waffle-sdk.lock.json", "packages/ripgrep", "scripts/with-build-cache.sh"],
        }),
      ).toThrow(/!== declared sourceTree/)

      expect(() =>
        buildCorrespondingSourceArchive({
          repoRoot: repoDir,
          family: "awk",
          assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.32/",
          sourceCommit: commit,
          sourceTree: tree,
          lock,
          runtimeTarballBytes: sdk.tarball.archiveBytes,
          wafflifyArchiveBytes,
          spdx: spdxV1,
          publicArtifacts: [publicArtifact],
          trackedPaths: ["waffle-sdk.lock.json"],
        }),
      ).toThrow(/has no tracked family tree under packages\/awk\//)

      expect(() =>
        buildCorrespondingSourceArchive({
          repoRoot: repoDir,
          family: "ripgrep",
          assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.32/",
          sourceCommit: commit,
          sourceTree: tree,
          lock,
          runtimeTarballBytes: sdk.tarball.archiveBytes,
          wafflifyArchiveBytes,
          spdx: spdxV1,
          publicArtifacts: [publicArtifact],
          trackedPaths: ["waffle-sdk.lock.json", "packages/ripgrep", "scripts/with-build-cache.sh"],
          extraEntries: [
            { path: "waffle-sdk.lock.json", bytes: Buffer.from("overwrite"), mode: 0o644 },
          ],
        }),
      ).toThrow(/collides with an existing/)

      const builtV1 = buildCorrespondingSourceArchive({
        repoRoot: repoDir,
        family: "ripgrep",
        assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.32/",
        sourceCommit: commit,
        sourceTree: tree,
        lock,
        runtimeTarballBytes: sdk.tarball.archiveBytes,
        wafflifyArchiveBytes,
        spdx: spdxV1,
        publicArtifacts: [publicArtifact],
        trackedPaths: ["waffle-sdk.lock.json", "packages/ripgrep", "scripts/with-build-cache.sh"],
      })
      const builtV2 = buildCorrespondingSourceArchive({
        repoRoot: repoDir,
        family: "ripgrep",
        assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.32/",
        sourceCommit: commit,
        sourceTree: tree,
        lock,
        runtimeTarballBytes: sdk.tarball.archiveBytes,
        wafflifyArchiveBytes,
        spdx: spdxV2,
        publicArtifacts: [publicArtifact],
        trackedPaths: ["waffle-sdk.lock.json", "packages/ripgrep", "scripts/with-build-cache.sh"],
      })
      expect(builtV1.receipt.spdxSha256).not.toBe(builtV2.receipt.spdxSha256)
      expect(builtV1.receipt.archiveSha256).not.toBe(builtV2.receipt.archiveSha256)

      const ordinarySysrootTgz = makeMockSysrootTarGz(sdk, wasiTarget)
      const threadsSysrootTgz = makeMockSysrootTarGz(sdk, WASI_THREADS_TARGET)
      const emptySysrootTgz = sdk.tooling.createDeterministicTarGz([
        {
          path: "lib/wasm32-wasip1/placeholder.txt",
          bytes: Buffer.from("incomplete"),
          mode: 0o644,
        },
      ])
      const fakeLibcSource = Buffer.from("mock-libc-source")

      // Default pin check rejects unpinned libc source & sysroot archive digests.
      expect(() =>
        prepareExtractedOfflineBuild({
          archiveBytes: builtV1.archiveBytes,
          receipt: builtV1.receipt,
          lock,
          libcSourceArchiveBytes: fakeLibcSource,
          sysrootArchivesByTarget: new Map<WasiTarget, Uint8Array>([
            [wasiTarget, ordinarySysrootTgz],
            [WASI_THREADS_TARGET, threadsSysrootTgz],
          ]),
        }),
      ).toThrow(/disagrees with archived SDK pin/)

      // Rejects missing threads target, incomplete sysroot outputs, and swapped target archives.
      expect(() =>
        prepareExtractedOfflineBuild({
          archiveBytes: builtV1.archiveBytes,
          receipt: builtV1.receipt,
          lock,
          libcSourceArchiveBytes: fakeLibcSource,
          sysrootArchivesByTarget: new Map<WasiTarget, Uint8Array>([
            [wasiTarget, ordinarySysrootTgz],
          ]),
          verifyLibcPin: () => {},
        }),
      ).toThrow(/missing sysroot archive for required target wasm32-wasip1-threads/)

      expect(() =>
        prepareExtractedOfflineBuild({
          archiveBytes: builtV1.archiveBytes,
          receipt: builtV1.receipt,
          lock,
          libcSourceArchiveBytes: fakeLibcSource,
          sysrootArchivesByTarget: new Map<WasiTarget, Uint8Array>([
            [wasiTarget, emptySysrootTgz],
            [WASI_THREADS_TARGET, threadsSysrootTgz],
          ]),
          verifyLibcPin: () => {},
        }),
      ).toThrow(/missing required output/)

      expect(() =>
        prepareExtractedOfflineBuild({
          archiveBytes: builtV1.archiveBytes,
          receipt: builtV1.receipt,
          lock,
          libcSourceArchiveBytes: fakeLibcSource,
          sysrootArchivesByTarget: new Map<WasiTarget, Uint8Array>([
            [wasiTarget, threadsSysrootTgz],
            [WASI_THREADS_TARGET, ordinarySysrootTgz],
          ]),
          verifyLibcPin: () => {},
        }),
      ).toThrow(/missing required output/)

      // Hydrate cleanly, check 0755 mode preservation, clean tagged content, and archived CLI vs Wasm replay.
      const hydrated = prepareExtractedOfflineBuild({
        archiveBytes: builtV1.archiveBytes,
        receipt: builtV1.receipt,
        lock,
        libcSourceArchiveBytes: fakeLibcSource,
        sysrootArchivesByTarget: new Map<WasiTarget, Uint8Array>([
          [wasiTarget, ordinarySysrootTgz],
          [WASI_THREADS_TARGET, threadsSysrootTgz],
        ]),
        expectedPaths: builtV1.receipt.includedPaths,
        verifyLibcPin: () => {},
      })
      try {
        expect(readFileSync(join(hydrated.root, "waffle-sdk.lock.json"), "utf8")).toBe("{}\n")
        const scriptMode =
          lstatSync(join(hydrated.root, "scripts", "with-build-cache.sh")).mode & 0o777
        expect(scriptMode).toBe(0o755)

        // Extract archived wafflify CLI directly from hydrated.wafflifyArchivePath and compare to archived Wasm.
        const archivedCli = await resolvePinnedWafflifyCli(lock, sdk.tooling, {
          archiveBytes: readFileSync(hydrated.wafflifyArchivePath),
        })
        try {
          const archivedNativePrep = createPinnedWafflifyPreparation(
            archivedCli.executablePath,
            sdk.tooling,
            { expectedBinarySha256: archivedCli.binarySha256 },
          )
          const archivedWasmPrep = await hydrated.loadArchivedWafflifyWasm()
          const replayNativePath = join(scratch, "rg-replay-native.wasm")
          const replayWasmPath = join(scratch, "rg-replay-wasm.wasm")
          sdk.tooling.stageProgram(
            rawGuestPath,
            replayNativePath,
            { profile: sdk.tooling.VerificationMode.None },
            undefined,
            { optimizerExecutable, prepare: archivedNativePrep, emitReferences: false },
          )
          sdk.tooling.stageProgram(
            rawGuestPath,
            replayWasmPath,
            { profile: sdk.tooling.VerificationMode.None },
            undefined,
            { optimizerExecutable, prepare: archivedWasmPrep, emitReferences: false },
          )
          const replayedNativeBytes = readFileSync(replayNativePath)
          const replayedWasmBytes = readFileSync(replayWasmPath)
          expect(sha256Hex(replayedNativeBytes)).toBe(sha256Hex(stagedBytes))
          expect(sha256Hex(replayedWasmBytes)).toBe(sha256Hex(stagedBytes))
          sdk.tooling.validatePreparedProgram(stagedDerivation, replayedNativeBytes)
          sdk.tooling.validatePreparedProgram(stagedDerivation, replayedWasmBytes)
        } finally {
          archivedCli.dispose()
        }

        // verifyReconstructedPathSet walks actual disk directory and rejects unlisted extras.
        const outDir = join(scratch, "reconstructed")
        mkdirSync(outDir, { recursive: true })
        writeFileSync(join(outDir, "a.wasm"), Buffer.from("aaa"))
        writeFileSync(join(outDir, "b.wasm"), Buffer.from("bbb"))
        const expectedMap = new Map<string, Uint8Array>([
          ["a.wasm", Buffer.from("aaa")],
          ["b.wasm", Buffer.from("bbb")],
        ])
        verifyReconstructedPathSet(expectedMap, outDir)
        writeFileSync(join(outDir, "unlisted-extra.wasm"), Buffer.from("zzz"))
        expect(() => verifyReconstructedPathSet(expectedMap, outDir)).toThrow(
          /without omissions or extras/,
        )
      } finally {
        hydrated.dispose()
      }
    } finally {
      resolved.dispose()
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)
})
