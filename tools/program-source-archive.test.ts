import { describe, expect, setDefaultTimeout, test } from "bun:test"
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
  createDeterministicTarGz,
  readDeterministicTarGzEntries,
  WASI_THREADS_TARGET,
  wasiSysrootOutputs,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import { BLENDER_THREAD_MAXIMUM_PAGES } from "./linked-artifacts.ts"
import {
  buildUpstreamArchiveExtraEntries,
  defaultReplayRunnerForFamily,
} from "./offline/family-offline-proof.ts"
import { fetchCachedArchive, fetchLibcSource } from "./offline/libc-source-fixture.ts"
import type { PackageSpdxClosure } from "./program-license-closure.ts"
import { LICENSE_CATEGORY, LICENSE_POLICY } from "./program-spdx.ts"
import {
  pinnedUpstreamArchivesForFamily,
  pinnedUpstreamArchivesForReleaseFamily,
  upstreamArchiveEntryPath,
} from "./offline/upstream-archives.ts"
import { FAMILY } from "./release-schema.ts"
import { SOURCE_MANIFEST_FILENAME } from "./staged-cache/primitives.ts"
import { requiredSourceInputsForFamily } from "./staged-cache/program-key.ts"
import {
  buildCorrespondingSourceArchive,
  prepareExtractedOfflineBuild,
  requiredTargetsForFamily,
  verifyArchiveAgainstReceipt,
  verifyReconstructedPathSet,
  type BuiltSourceArchive,
  type CorrespondingSourceManifest,
} from "./program-source-archive.ts"
import { readCommittedSdkLock, sha256Hex } from "./runtime-bootstrap.ts"
import {
  createPinnedProgramPreparation,
  createPinnedWafflifyPreparation,
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
} from "./wafflify-cli.ts"

/** The tests start other processes, which can take seconds on a busy machine. */
setDefaultTimeout(60_000)

const REPO_ROOT = resolve(import.meta.dirname, "..")
const SDK_CACHE_DIR = join(REPO_ROOT, ".waffle-cache", "sdk")
const REPLAY_SCRIPT_PATH = resolve(REPO_ROOT, "tools/offline/replay-stage-program.ts")
const NONTRIVIAL_DATA_SEGMENT_BYTES = 65536

function encodeU32(value: number): number[] {
  const bytes: number[] = []
  let current = value >>> 0
  do {
    let byte = current & 0x7f
    current >>>= 7
    if (current !== 0) byte |= 0x80
    bytes.push(byte)
  } while (current !== 0)
  return bytes
}

function encodeName(text: string): number[] {
  const raw = Array.from(Buffer.from(text, "utf8"))
  return encodeU32(raw.length).concat(raw)
}

function wasmSection(id: number, payload: readonly number[]): number[] {
  return [id].concat(encodeU32(payload.length), payload)
}

function wasmBody(instructions: readonly number[]): number[] {
  const body = [0x00].concat(instructions, [0x0b])
  return encodeU32(body.length).concat(body)
}

function threadedBlenderFixtureWithData(dataSegment: Uint8Array): Uint8Array {
  const typeSection = wasmSection(
    1,
    [0x03, 0x60, 0x01, 0x7f, 0x01, 0x7f, 0x60, 0x00, 0x00, 0x60, 0x02, 0x7f, 0x7f, 0x00],
  )
  const importSection = wasmSection(
    2,
    [0x02].concat(
      encodeName("env"),
      encodeName("memory"),
      [0x02, 0x03],
      encodeU32(16384),
      encodeU32(BLENDER_THREAD_MAXIMUM_PAGES),
      encodeName("wasi"),
      encodeName("thread-spawn"),
      [0x00, 0x00],
    ),
  )
  const funcSection = wasmSection(3, [0x02, 0x01, 0x02])
  const exportSection = wasmSection(
    7,
    [0x02].concat(
      encodeName("_start"),
      [0x00, 0x01],
      encodeName("wasi_thread_start"),
      [0x00, 0x02],
    ),
  )
  const codeSection = wasmSection(10, [0x02].concat(wasmBody([]), wasmBody([])))
  const dataPayload = [0x01, 0x00, 0x41, 0x00, 0x0b].concat(
    encodeU32(dataSegment.byteLength),
    Array.from(dataSegment),
  )
  const dataSection = wasmSection(11, dataPayload)
  const targetFeatures = wasmSection(
    0,
    encodeName("target_features").concat(
      [0x02, 0x2b],
      encodeName("atomics"),
      [0x2b],
      encodeName("bulk-memory"),
    ),
  )
  return new Uint8Array(
    [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].concat(
      typeSection,
      importSection,
      funcSection,
      exportSection,
      codeSection,
      dataSection,
      targetFeatures,
    ),
  )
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
  const { archive: archiveName, archiveSha256 } = sdk.tooling.programOptimizer
  const url = `https://github.com/WebAssembly/binaryen/releases/download/version_133/${archiveName}`
  const archiveBytes = await fetchCachedArchive(sdk, SDK_CACHE_DIR, url, archiveName, archiveSha256)
  const archiveFile = join(scratchDir, archiveName)
  writeFileSync(archiveFile, archiveBytes)
  execFileSync("tar", ["-xzf", archiveFile, "-C", scratchDir, "binaryen-version_133/bin/wasm-opt"])
  return join(scratchDir, "binaryen-version_133", "bin", "wasm-opt")
}

function createFixtureGitRepo(
  scratch: string,
  lock: ReturnType<typeof readCommittedSdkLock>,
): {
  readonly repoDir: string
  readonly commit: string
  readonly tree: string
  readonly lockText: string
} {
  const repoDir = join(scratch, "fixture-repo")
  mkdirSync(join(repoDir, "packages", "ripgrep", "fixtures"), { recursive: true })
  mkdirSync(join(repoDir, "packages", "program-support"), { recursive: true })
  mkdirSync(join(repoDir, "scripts"), { recursive: true })
  const lockText = `${JSON.stringify(lock, null, 2)}\n`
  writeFileSync(join(repoDir, "waffle-sdk.lock.json"), lockText)
  writeFileSync(join(repoDir, "package.json"), '{"name":"fixture","private":true}\n')
  writeFileSync(join(repoDir, "bun.lock"), "{}\n")
  writeFileSync(join(repoDir, "bunfig.toml"), "[install]\n")
  writeFileSync(join(repoDir, "tsconfig.json"), "{}\n")
  writeFileSync(join(repoDir, "Cargo.toml"), "[workspace]\nmembers = []\n")
  writeFileSync(join(repoDir, "Cargo.lock"), "# lock\nversion = 4\n")
  writeFileSync(join(repoDir, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.98.1"\n')
  writeFileSync(join(repoDir, "README.md"), "# fixture\n")
  writeFileSync(join(repoDir, "LICENSE"), "fixture license\n")
  writeFileSync(join(repoDir, "REBUILDING.md"), "# fixture steps\n")
  writeFileSync(join(repoDir, "packages", "ripgrep", "build-recipe.json"), '{"name":"ripgrep"}\n')
  writeFileSync(join(repoDir, "packages", "ripgrep", "fixtures", "rg-raw.wasm"), minimalGuest())
  writeFileSync(
    join(repoDir, "packages", "program-support", "Cargo.toml"),
    '[package]\nname = "program-support"\n',
  )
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
  return { repoDir, commit, tree, lockText }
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

/** The archive with one file taken out or exchanged. Its manifest and its receipt agree with it. */
function withFile(
  built: BuiltSourceArchive,
  path: string,
  bytes: Uint8Array | null,
): BuiltSourceArchive {
  const { files } = readDeterministicTarGzEntries(
    built.archiveBytes,
    built.receipt.archiveFilename,
    false,
  )
  const manifest = JSON.parse(built.manifestJson) as CorrespondingSourceManifest
  files.delete(path)
  if (bytes) files.set(path, Buffer.from(bytes))
  const records = manifest.files
    .filter((record) => files.has(record.path))
    .map((record) => {
      const content = files.get(record.path)!
      return { ...record, bytes: content.byteLength, sha256: sha256Hex(content) }
    })
  const manifestJson = `${JSON.stringify({ ...manifest, files: records }, null, 2)}\n`
  files.set(SOURCE_MANIFEST_FILENAME, Buffer.from(manifestJson))
  const archiveBytes = createDeterministicTarGz(
    Array.from(files, ([name, content]) => ({ path: name, bytes: content, mode: 0o644 })),
  )
  const archiveSha256 = sha256Hex(archiveBytes)
  const receipt = {
    ...built.receipt,
    archiveFilename: `${manifest.family}-source-${archiveSha256}.tar.gz`,
    archiveBytes: archiveBytes.byteLength,
    archiveSha256,
    manifestSha256: sha256Hex(Buffer.from(manifestJson)),
    includedPaths: records.map((record) => record.path),
  }
  return { archiveBytes, receipt, manifestJson }
}

function assertHydratedSysrootOutputs(
  sysroots: ReadonlyMap<WasiTarget, string>,
  targets: readonly WasiTarget[],
): void {
  for (const target of targets) {
    const sysrootDir = sysroots.get(target)
    expect(sysrootDir).toBeDefined()
    expect(existsSync(join(sysrootDir!, "sysroot"))).toBe(false)
    for (const relOutput of wasiSysrootOutputs(target)) {
      expect(existsSync(join(sysrootDir!, relOutput))).toBe(true)
    }
  }
}

describe("corresponding source archives and offline replay", () => {
  test("verifies tagged Git trees, modes, SPDX closure binding, real pinned sysroots, and archived CLI/Wasm replay", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR })
    const scratch = mkdtempSync(join(tmpdir(), "waffle-source-archive-test-"))
    try {
      expect(requiredTargetsForFamily("ripgrep")).toEqual([wasiTarget, WASI_THREADS_TARGET])
      expect(requiredTargetsForFamily("git-wasi")).toEqual([WASI_THREADS_TARGET])
      expect(requiredTargetsForFamily("awk")).toEqual([wasiTarget])

      const libcPin = sdk.tooling.readWasiLibcPin(sdk.tooling.runtimeBuildInputs().root)
      const [libcSourceBytes, ordinarySysrootBytes, threadsSysrootBytes] = await Promise.all([
        fetchLibcSource(sdk, SDK_CACHE_DIR),
        fetchCachedArchive(
          sdk,
          SDK_CACHE_DIR,
          libcPin.sysroots[wasiTarget].url,
          libcPin.sysroots[wasiTarget].asset,
          libcPin.sysroots[wasiTarget].sha256,
        ),
        fetchCachedArchive(
          sdk,
          SDK_CACHE_DIR,
          libcPin.sysroots[WASI_THREADS_TARGET].url,
          libcPin.sysroots[WASI_THREADS_TARGET].asset,
          libcPin.sysroots[WASI_THREADS_TARGET].sha256,
        ),
      ])

      const wafflifyArchiveBytes = readFileSync(
        join(SDK_CACHE_DIR, "archives", `${lock.wafflify.sha256}-${lock.wafflify.filename}`),
      )
      const { repoDir, commit, tree, lockText } = createFixtureGitRepo(scratch, lock)
      const optimizerExecutable = await resolvePinnedOptimizer(sdk, scratch)
      const nativePrep = createPinnedWafflifyPreparation(resolved.executablePath, sdk.tooling, {
        expectedBinarySha256: resolved.binarySha256,
      })

      // Stage the tracked guest committed inside the fixture repo.
      const trackedGuestPath = join(repoDir, "packages", "ripgrep", "fixtures", "rg-raw.wasm")
      const stagedGuestPath = join(scratch, "rg.wasm")
      sdk.tooling.stageProgram(
        trackedGuestPath,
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

      const fullTrackedPaths = [
        "LICENSE",
        "REBUILDING.md",
        "waffle-sdk.lock.json",
        "package.json",
        "bun.lock",
        "bunfig.toml",
        "tsconfig.json",
        "Cargo.toml",
        "Cargo.lock",
        "rust-toolchain.toml",
        "packages/ripgrep",
        "packages/program-support",
        "scripts",
      ]

      // Rejects arbitrary sourceTree, nonexistent family tree, omitted shared inputs, lock mismatch, and tracked collisions.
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
          libcSourceArchiveBytes: libcSourceBytes,
          spdx: spdxV1,
          publicArtifacts: [publicArtifact],
          trackedPaths: fullTrackedPaths,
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
          libcSourceArchiveBytes: libcSourceBytes,
          spdx: spdxV1,
          publicArtifacts: [publicArtifact],
          trackedPaths: fullTrackedPaths,
        }),
      ).toThrow(/has no tracked tree under packages\/awk\//)

      // Omitting waffle-sdk.lock.json, Cargo.lock, or shared Rust crates from ripgrep is rejected.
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
          libcSourceArchiveBytes: libcSourceBytes,
          spdx: spdxV1,
          publicArtifacts: [publicArtifact],
          trackedPaths: ["LICENSE", "REBUILDING.md", "packages/ripgrep"],
        }),
      ).toThrow(/omits required shared input: waffle-sdk\.lock\.json/)

      const withoutCargoLock = fullTrackedPaths.filter((path) => path !== "Cargo.lock")
      const withoutSupportCrate = fullTrackedPaths.filter(
        (path) => path !== "packages/program-support",
      )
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
          libcSourceArchiveBytes: libcSourceBytes,
          spdx: spdxV1,
          publicArtifacts: [publicArtifact],
          trackedPaths: withoutCargoLock,
        }),
      ).toThrow(/omits required shared input: Cargo\.lock/)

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
          libcSourceArchiveBytes: libcSourceBytes,
          spdx: spdxV1,
          publicArtifacts: [publicArtifact],
          trackedPaths: withoutSupportCrate,
        }),
      ).toThrow(/omits tracked file: packages\/program-support\/Cargo\.toml/)

      // extraEntries cannot overwrite or shadow any tracked file in the tagged tree (even one omitted from trackedPaths).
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
          libcSourceArchiveBytes: libcSourceBytes,
          spdx: spdxV1,
          publicArtifacts: [publicArtifact],
          trackedPaths: fullTrackedPaths,
          extraEntries: [{ path: "README.md", bytes: Buffer.from("shadowed"), mode: 0o644 }],
        }),
      ).toThrow(/collides with a tracked or dependency entry/)

      // Tagged waffle-sdk.lock.json must match the supplied SDK lock.
      const mismatchedLock = {
        ...lock,
        runtime: { ...lock.runtime, version: "0.0.999" },
      }
      expect(() =>
        buildCorrespondingSourceArchive({
          repoRoot: repoDir,
          family: "ripgrep",
          assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.32/",
          sourceCommit: commit,
          sourceTree: tree,
          lock: mismatchedLock,
          runtimeTarballBytes: sdk.tarball.archiveBytes,
          wafflifyArchiveBytes,
          libcSourceArchiveBytes: libcSourceBytes,
          spdx: spdxV1,
          publicArtifacts: [publicArtifact],
          trackedPaths: fullTrackedPaths,
        }),
      ).toThrow(/waffle-sdk\.lock\.json disagrees with supplied SDK lock/)

      const builtV1 = buildCorrespondingSourceArchive({
        repoRoot: repoDir,
        family: "ripgrep",
        assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.32/",
        sourceCommit: commit,
        sourceTree: tree,
        lock,
        runtimeTarballBytes: sdk.tarball.archiveBytes,
        wafflifyArchiveBytes,
        libcSourceArchiveBytes: libcSourceBytes,
        spdx: spdxV1,
        publicArtifacts: [publicArtifact],
        trackedPaths: fullTrackedPaths,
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
        libcSourceArchiveBytes: libcSourceBytes,
        spdx: spdxV2,
        publicArtifacts: [publicArtifact],
        trackedPaths: fullTrackedPaths,
      })
      expect(builtV1.receipt.spdxSha256).not.toBe(builtV2.receipt.spdxSha256)
      expect(builtV1.receipt.archiveSha256).not.toBe(builtV2.receipt.archiveSha256)

      expect(() =>
        verifyArchiveAgainstReceipt(
          builtV1.archiveBytes,
          { ...builtV1.receipt, targets: [wasiTarget] },
          lock,
        ),
      ).toThrow(/canonical required targets/)
      // Carries the exact source of the C library the programs link, and nothing else for it.
      const libcPath = `deps/${libcPin.sourceAsset}`
      const archived = verifyArchiveAgainstReceipt(builtV1.archiveBytes, builtV1.receipt, lock)
      expect(sha256Hex(archived.files.get(libcPath)!)).toBe(libcPin.sourceSha256)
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
          libcSourceArchiveBytes: Buffer.from("wrong-libc-source"),
          spdx: spdxV1,
          publicArtifacts: [publicArtifact],
          trackedPaths: fullTrackedPaths,
        }),
      ).toThrow(/wasi-libc source archive sha256 disagrees/)
      // A reader refuses an archive without that source, or with another, even when all else agrees.
      const read = (built: BuiltSourceArchive) =>
        verifyArchiveAgainstReceipt(built.archiveBytes, built.receipt, lock)
      read(withFile(builtV1, libcPath, libcSourceBytes))
      expect(() => read(withFile(builtV1, libcPath, null))).toThrow(
        /Archive missing the wasi-libc source/,
      )
      expect(() => read(withFile(builtV1, libcPath, Buffer.from("other source")))).toThrow(
        /wasi-libc source archive sha256 disagrees/,
      )

      // Rejects a missing threads sysroot and swapped pinned sysroots.

      expect(() =>
        prepareExtractedOfflineBuild({
          archiveBytes: builtV1.archiveBytes,
          receipt: builtV1.receipt,
          lock,
          sysrootArchivesByTarget: new Map<WasiTarget, Uint8Array>([
            [wasiTarget, ordinarySysrootBytes],
          ]),
        }),
      ).toThrow(/missing sysroot archive for required target wasm32-wasip1-threads/)

      expect(() =>
        prepareExtractedOfflineBuild({
          archiveBytes: builtV1.archiveBytes,
          receipt: builtV1.receipt,
          lock,
          sysrootArchivesByTarget: new Map<WasiTarget, Uint8Array>([
            [wasiTarget, threadsSysrootBytes],
            [WASI_THREADS_TARGET, ordinarySysrootBytes],
          ]),
        }),
      ).toThrow(/disagrees with archived SDK pin/)

      // Hydrate cleanly using default pin verification and BOTH real pinned sysroot/ archives!
      const hydrated = prepareExtractedOfflineBuild({
        archiveBytes: builtV1.archiveBytes,
        receipt: builtV1.receipt,
        lock,
        sysrootArchivesByTarget: new Map<WasiTarget, Uint8Array>([
          [wasiTarget, ordinarySysrootBytes],
          [WASI_THREADS_TARGET, threadsSysrootBytes],
        ]),
        expectedPaths: builtV1.receipt.includedPaths,
      })
      try {
        expect(readFileSync(join(hydrated.root, "waffle-sdk.lock.json"), "utf8")).toBe(lockText)
        const scriptMode =
          lstatSync(join(hydrated.root, "scripts", "with-build-cache.sh")).mode & 0o777
        expect(scriptMode).toBe(0o755)

        // Verify both hydrated sysroots stripped the `sysroot/` prefix to match SDK layout.
        assertHydratedSysrootOutputs(hydrated.sysroots, [wasiTarget, WASI_THREADS_TARGET])

        // Recover input from the hydrated archive and replay with archived CLI and archived Wasm.
        const archivedGuestInput = join(
          hydrated.root,
          "packages",
          "ripgrep",
          "fixtures",
          "rg-raw.wasm",
        )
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
            archivedGuestInput,
            replayNativePath,
            { profile: sdk.tooling.VerificationMode.None },
            undefined,
            { optimizerExecutable, prepare: archivedNativePrep, emitReferences: false },
          )
          sdk.tooling.stageProgram(
            archivedGuestInput,
            replayWasmPath,
            { profile: sdk.tooling.VerificationMode.None },
            undefined,
            { optimizerExecutable, prepare: archivedWasmPrep, emitReferences: false },
          )
          const replayedNativeBytes = readFileSync(replayNativePath)
          const replayedWasmBytes = readFileSync(replayWasmPath)
          const replayedNativeDerivation: unknown = JSON.parse(
            readFileSync(join(scratch, "rg-replay-native-program.json"), "utf8"),
          )
          const replayedWasmDerivation: unknown = JSON.parse(
            readFileSync(join(scratch, "rg-replay-wasm-program.json"), "utf8"),
          )
          expect(sha256Hex(replayedNativeBytes)).toBe(sha256Hex(stagedBytes))
          expect(sha256Hex(replayedWasmBytes)).toBe(sha256Hex(stagedBytes))
          expect(replayedNativeDerivation).toEqual(replayedWasmDerivation)
          expect(replayedNativeDerivation).toEqual(stagedDerivation)
          sdk.tooling.validatePreparedProgram(replayedNativeDerivation, replayedNativeBytes)
          sdk.tooling.validatePreparedProgram(replayedWasmDerivation, replayedWasmBytes)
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

  test("unifies Blender's 45 pinned upstream archives across writer and assembler and verifies cold offline archive", async () => {
    const byFamily = pinnedUpstreamArchivesForFamily(FAMILY.BLENDER, REPO_ROOT)
    const byRelease = pinnedUpstreamArchivesForReleaseFamily(FAMILY.BLENDER, REPO_ROOT)
    expect(byFamily).toEqual(byRelease)
    expect(byFamily.length).toBe(45)

    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, {
      cacheDir: SDK_CACHE_DIR,
    })
    const scratch = mkdtempSync(join(tmpdir(), "waffle-blender-src-archive-"))
    try {
      const runtimeTarballBytes = readFileSync(
        join(
          SDK_CACHE_DIR,
          "archives",
          `runtime-${lock.runtime.version}-${lock.runtime.sha256}.tgz`,
        ),
      )
      const wafflifyArchiveBytes = readFileSync(
        join(SDK_CACHE_DIR, "archives", `${lock.wafflify.sha256}-${lock.wafflify.filename}`),
      )
      const libcPin = sdk.tooling.readWasiLibcPin(sdk.inputs.root)
      const libcSourceArchiveBytes = await fetchLibcSource(sdk, SDK_CACHE_DIR)
      const sysrootArchivesByTarget = new Map<WasiTarget, Uint8Array>()
      const cxxSysrootArchivesByTarget = new Map<WasiTarget, Uint8Array>()
      for (const target of requiredTargetsForFamily(FAMILY.BLENDER)) {
        const sysroot = libcPin.sysroots[target]
        sysrootArchivesByTarget.set(
          target,
          await fetchCachedArchive(sdk, SDK_CACHE_DIR, sysroot.url, sysroot.asset, sysroot.sha256),
        )
        const cxx = libcPin.cxxSysroots[target]
        cxxSysrootArchivesByTarget.set(
          target,
          await fetchCachedArchive(sdk, SDK_CACHE_DIR, cxx.url, cxx.asset, cxx.sha256),
        )
      }

      const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }).trim()
      const sourceTree = execFileSync("git", ["rev-parse", "--verify", `${sourceCommit}^{tree}`], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }).trim()
      const { requiredFiles, requiredTrees, requiredTrackedPrefixes } =
        requiredSourceInputsForFamily(FAMILY.BLENDER)
      const trackedPaths = Array.from(
        new Set<string>([
          `packages/${FAMILY.BLENDER}`,
          ...requiredFiles,
          ...requiredTrees,
          ...requiredTrackedPrefixes.map((prefix) =>
            prefix.endsWith("/") ? prefix.slice(0, -1) : prefix,
          ),
        ]),
      )
      trackedPaths.sort()
      const syntheticUpstreams = byFamily.map((archive) => ({
        path: upstreamArchiveEntryPath(archive.sha256),
        bytes: Buffer.from(`synthetic-upstream:${archive.label}\n`),
        mode: 0o644,
      }))
      const publicArtifact = {
        path: "blender.wasm",
        filename: "blender.wasm",
        bytes: 16,
        sha256: "a".repeat(64),
        mediaType: "application/wasm",
      }
      const spdx: PackageSpdxClosure = {
        schema: "waffle-spdx-closure/1",
        policy: LICENSE_POLICY.COPYLEFT_OPT_IN,
        inBaseClosure: false,
        declaredSpdx: "GPL-3.0-or-later",
        selectedBranches: ["GPL-3.0-or-later"],
        effectiveSpdx: "GPL-3.0-or-later",
        category: LICENSE_CATEGORY.COPYLEFT,
        licenseTexts: [],
        components: [],
        artifacts: [
          {
            path: publicArtifact.path,
            bytes: publicArtifact.bytes,
            sha256: publicArtifact.sha256,
            effectiveSpdx: "GPL-3.0-or-later",
            selectedBranches: ["GPL-3.0-or-later"],
            category: LICENSE_CATEGORY.COPYLEFT,
            componentCount: 0,
          },
        ],
      }
      const built = buildCorrespondingSourceArchive({
        repoRoot: REPO_ROOT,
        family: FAMILY.BLENDER,
        assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.42/sources/",
        sourceCommit,
        sourceTree,
        lock,
        runtimeTarballBytes,
        wafflifyArchiveBytes,
        libcSourceArchiveBytes,
        spdx,
        publicArtifacts: [publicArtifact],
        trackedPaths,
        extraEntries: syntheticUpstreams,
      })

      const verified = verifyArchiveAgainstReceipt(built.archiveBytes, built.receipt, lock)
      for (const archive of byFamily) {
        expect(verified.files.has(upstreamArchiveEntryPath(archive.sha256))).toBe(true)
      }

      const hydrated = prepareExtractedOfflineBuild({
        archiveBytes: built.archiveBytes,
        receipt: built.receipt,
        lock,
        sysrootArchivesByTarget,
        cxxSysrootArchivesByTarget,
        expectedPaths: built.receipt.includedPaths,
      })
      try {
        const cxxSysroot = hydrated.sysroots.get(WASI_THREADS_TARGET)
        expect(cxxSysroot).toBeTruthy()
        expect(existsSync(join(cxxSysroot!, "include/c++/v1"))).toBe(true)
      } finally {
        hydrated.dispose()
      }

      // Removing a pinned tracked input (e.g., packages/wink) must fail closed.
      const withoutWink = trackedPaths.filter((path) => path !== "packages/wink")
      expect(() =>
        buildCorrespondingSourceArchive({
          repoRoot: REPO_ROOT,
          family: FAMILY.BLENDER,
          assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.42/sources/",
          sourceCommit,
          sourceTree,
          lock,
          runtimeTarballBytes,
          wafflifyArchiveBytes,
          libcSourceArchiveBytes,
          spdx,
          publicArtifacts: [
            {
              path: "blender.wasm",
              filename: "blender.wasm",
              bytes: 16,
              sha256: "a".repeat(64),
              mediaType: "application/wasm",
            },
          ],
          trackedPaths: withoutWink,
          extraEntries: syntheticUpstreams,
        }),
      ).toThrow(/omits tracked file: packages\/wink\//)

      // Missing pinned upstream archive directory or missing pinned file on disk must fail writer closed.
      expect(() => buildUpstreamArchiveExtraEntries(REPO_ROOT, FAMILY.BLENDER, undefined)).toThrow(
        /requires WAFFLE_UPSTREAM_ARCHIVE_DIR/,
      )
      const emptyUpstreamDir = join(scratch, "empty-upstreams")
      mkdirSync(emptyUpstreamDir, { recursive: true })
      expect(() =>
        buildUpstreamArchiveExtraEntries(REPO_ROOT, FAMILY.BLENDER, emptyUpstreamDir),
      ).toThrow(/Missing pre-downloaded blender\/blender archive in WAFFLE_UPSTREAM_ARCHIVE_DIR/)

      // Removing any pinned upstream archive from expectedPaths must fail offline hydration.
      const missingUpstream = built.receipt.includedPaths.filter(
        (path) => path !== upstreamArchiveEntryPath(byFamily[0]!.sha256),
      )
      expect(() =>
        prepareExtractedOfflineBuild({
          archiveBytes: built.archiveBytes,
          receipt: built.receipt,
          lock,
          sysrootArchivesByTarget,
          cxxSysrootArchivesByTarget,
          expectedPaths: missingUpstream,
        }),
      ).toThrow(/Offline build archive path set disagrees with expected complete set/)
    } finally {
      resolved.dispose()
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)

  test("blender staging and offline replay match byte-for-byte on nontrivial gzip companions", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR })
    const scratch = mkdtempSync(join(tmpdir(), "waffle-blender-replay-parity-"))
    try {
      const optimizerExecutable = await resolvePinnedOptimizer(sdk, scratch)
      const runtimeDir = resolve(REPO_ROOT, "node_modules", "@waffle-os", "runtime")
      const wafflifyWasmPath = join(runtimeDir, "interrupt", "wafflify.wasm")
      const dataSegment = new Uint8Array(
        readFileSync(wafflifyWasmPath).subarray(0, NONTRIVIAL_DATA_SEGMENT_BYTES),
      )
      expect(dataSegment.byteLength).toBe(NONTRIVIAL_DATA_SEGMENT_BYTES)

      const rawWasmPath = join(scratch, "raw", "blender.wasm")
      const stagedDir = join(scratch, "staged")
      const replayDir = join(scratch, "replay")
      mkdirSync(join(scratch, "raw"), { recursive: true })
      mkdirSync(stagedDir, { recursive: true })
      mkdirSync(replayDir, { recursive: true })
      writeFileSync(rawWasmPath, threadedBlenderFixtureWithData(dataSegment))

      const verification = {
        profile: sdk.tooling.VerificationMode.Shared,
        target: WASI_THREADS_TARGET,
        threadMaximumPages: BLENDER_THREAD_MAXIMUM_PAGES,
      }
      const prepare = await createPinnedProgramPreparation(resolved.executablePath, sdk.tooling, {
        expectedBinarySha256: resolved.binarySha256,
      })
      sdk.tooling.stageProgram(
        rawWasmPath,
        join(stagedDir, "blender.wasm"),
        verification,
        undefined,
        {
          optimizerExecutable,
          prepare: prepare("blender"),
          emitReferences: false,
        },
      )

      const specPath = join(scratch, "replay-spec.json")
      writeFileSync(
        specPath,
        JSON.stringify({
          runtimeDir,
          programs: [
            {
              id: "blender",
              rawWasmPath,
              destWasmPath: join(replayDir, "blender.wasm"),
              verification,
              emitSymbols: false,
            },
          ],
        }),
      )
      const runner = defaultReplayRunnerForFamily(FAMILY.BLENDER)
      expect(runner).toBe("bun")
      const executable = typeof Bun !== "undefined" ? process.execPath : "bun"
      execFileSync(executable, [REPLAY_SCRIPT_PATH, specPath], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          WASM_OPT: optimizerExecutable,
          WAFFLIFY_BIN: resolved.executablePath,
        },
        stdio: "inherit",
        maxBuffer: 32 * 1024 * 1024,
      })

      const expectedFiles = new Map<string, Uint8Array>()
      for (const name of [
        "blender.wasm",
        "blender.wasm.gz",
        "blender.wasm.br",
        "blender-program.json",
      ]) {
        expectedFiles.set(name, readFileSync(join(stagedDir, name)))
      }
      expect(expectedFiles.get("blender.wasm.gz")!.byteLength).toBeGreaterThan(1024)
      verifyReconstructedPathSet(expectedFiles, replayDir)
    } finally {
      resolved.dispose()
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)
})
