import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import {
  WASI_THREADS_TARGET,
  stageProgram,
  wasiTarget,
  type TarEntry,
  type WasiGuestVerification,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import { readFamilyInventory, type OnboardedFamily } from "./family-spec.ts"
import type { AdmittedFamilyResult } from "./program-admission.ts"
import type { PackageSpdxClosure } from "./program-license-closure.ts"
import {
  buildCorrespondingSourceArchive,
  prepareExtractedOfflineBuild,
  requiredTargetsForFamily,
  verifyReconstructedPathSet,
  type PublicArtifactSummary,
} from "./program-source-archive.ts"
import { requiredSourceInputsForFamily } from "./program-staged-cache-key.ts"
import { PYTHON_UPSTREAM_ARCHIVE } from "./python-descriptor.ts"
import { FAMILY, PYTHON_CONTRACT } from "./release-schema.ts"
import {
  readCacheFileSafe,
  readPinnedUpstreamArchive,
  sha256Hex,
  writeCacheFileAtomic,
} from "./runtime-bootstrap.ts"
import type { WaffleSdkLock } from "./sdk-lock.ts"
import { defaultSdkCacheDir, type VerifiedInstalledSdk } from "./wafflify-cli.ts"

const PYTHON_REQUIRED_IMPORTS = [
  "runtime_proc.process_id",
  "runtime_fs.cwd_route",
  "runtime_net.socket",
  "runtime_net.sendto",
] as const

export const PYTHON_UPSTREAM_ARCHIVE_ENTRY = `upstream/cpython-${PYTHON_UPSTREAM_ARCHIVE.sha256}.tar.xz`

export interface FamilyOfflineProofOptions {
  readonly repoRoot: string
  readonly family: OnboardedFamily
  readonly packageRoot: string
  readonly sourceCommit: string
  readonly lock: WaffleSdkLock
  readonly sdk: VerifiedInstalledSdk
  readonly spdx: PackageSpdxClosure
  readonly publicArtifacts: readonly PublicArtifactSummary[]
  readonly admitted: AdmittedFamilyResult
  readonly rawRoutes: readonly { readonly routeId: string; readonly wasmPath: string }[]
  readonly sdkCacheDir?: string
  readonly wasiLibcArchiveDir?: string
  readonly upstreamArchiveDir?: string
}

export interface FamilyOfflineProofResult {
  readonly archiveFilename: string
  readonly archiveSha256: string
  readonly archiveBytes: number
  readonly replayedPrograms: readonly string[]
  readonly verifiedOutputCount: number
}

function defaultWasiLibcArchiveDir(repoRoot: string): string {
  return resolve(repoRoot, ".waffle-cache", "wasi-libc", "archives")
}

async function readVerifiedLibcArchive(
  sdk: VerifiedInstalledSdk,
  archiveDir: string,
  url: string,
  assetName: string,
  expectedSha256: string,
): Promise<Uint8Array> {
  const fileName = `${expectedSha256}-${assetName}`
  const cachedPath = join(archiveDir, fileName)
  const existing = readCacheFileSafe(cachedPath)
  if (existing && sha256Hex(existing) === expectedSha256) return existing
  if (process.env.GITHUB_ACTIONS === "true") {
    throw new Error(
      `Missing pre-cached wasi-libc archive "${fileName}" in ${archiveDir} under GITHUB_ACTIONS=true`,
    )
  }
  const response = await sdk.tooling.releaseDownload(url, { expectedSha256 })
  assert.ok(response.ok, `Failed to download ${url}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(sha256Hex(bytes), expectedSha256, `SHA-256 mismatch for ${assetName}`)
  writeCacheFileAtomic(archiveDir, fileName, bytes)
  return bytes
}

function resolveTrackedPathsForFamily(repoRoot: string, family: OnboardedFamily): string[] {
  const { requiredFiles, requiredTrees, requiredTrackedPrefixes } =
    requiredSourceInputsForFamily(family)
  const paths = new Set<string>([`packages/${family}`])
  for (const file of requiredFiles) paths.add(file)
  for (const tree of requiredTrees) paths.add(tree)
  for (const prefix of requiredTrackedPrefixes) {
    paths.add(prefix.endsWith("/") ? prefix.slice(0, -1) : prefix)
  }
  return Array.from(paths)
    .filter((entry) => existsSync(resolve(repoRoot, entry)))
    .toSorted()
}

function readCachedSdkDependencyBytes(
  sdkCacheDir: string,
  fileName: string,
  expectedBytes: number,
  expectedSha256: string,
  label: string,
): Uint8Array {
  const fullPath = join(sdkCacheDir, fileName)
  const bytes = readCacheFileSafe(fullPath)
  assert.ok(bytes, `Missing cached ${label} archive at ${fullPath}`)
  assert.equal(bytes.byteLength, expectedBytes, `${label} archive byte length mismatch`)
  assert.equal(sha256Hex(bytes), expectedSha256, `${label} archive sha256 mismatch`)
  return bytes
}

function buildPythonUpstreamExtraEntries(upstreamArchiveDir: string | undefined): TarEntry[] {
  assert.ok(
    upstreamArchiveDir !== undefined && upstreamArchiveDir.trim().length > 0,
    "Offline proof for python requires WAFFLE_UPSTREAM_ARCHIVE_DIR with the verified CPython archive",
  )
  const archiveBytes = readPinnedUpstreamArchive(upstreamArchiveDir, PYTHON_UPSTREAM_ARCHIVE)
  return [
    {
      path: PYTHON_UPSTREAM_ARCHIVE_ENTRY,
      bytes: Buffer.from(archiveBytes),
      mode: 0o644,
    },
  ]
}

function matchRawWasmPath(
  programId: string,
  rawRoutes: readonly { readonly routeId: string; readonly wasmPath: string }[],
  target: WasiTarget,
): string {
  const targetMatches = rawRoutes.filter((route) => {
    const base = route.wasmPath.split("/").pop()
    if (base === `${programId}.wasm`) return true
    if (programId === "rg-threads" && base === "rg.wasm" && route.wasmPath.includes(target)) {
      return true
    }
    return false
  })
  assert.equal(
    targetMatches.length,
    1,
    `Expected exactly 1 raw Wasm route for program "${programId}" (${target}), found ${targetMatches.length}`,
  )
  return targetMatches[0]!.wasmPath
}

function recordReplayedProgramFiles(
  program: AdmittedFamilyResult["programs"][number],
  replayDir: string,
  replayedFiles: Set<string>,
): void {
  replayedFiles.add(program.wasmPath)
  replayedFiles.add(program.derivationPath)
  for (const companion of program.companions) replayedFiles.add(companion.path)
  if (!program.symbolsPath) return
  replayedFiles.add(program.symbolsPath)
  for (const suffix of [".gz", ".br"] as const) {
    const companionPath = `${program.symbolsPath}${suffix}`
    if (existsSync(join(replayDir, companionPath))) replayedFiles.add(companionPath)
  }
}

function stageReplayedPrograms(
  options: FamilyOfflineProofOptions,
  wasmPreparation: Awaited<
    ReturnType<ReturnType<typeof prepareExtractedOfflineBuild>["loadArchivedWafflifyWasm"]>
  >,
  replayDir: string,
): { readonly replayedPrograms: string[]; readonly replayedFiles: Set<string> } {
  const inventory = readFamilyInventory(options.repoRoot, options.family)
  const targetByProgram = new Map(inventory.programs.map((entry) => [entry.id, entry.target]))
  const replayedFiles = new Set<string>()
  const replayedPrograms: string[] = []
  for (const program of options.admitted.programs) {
    const target = targetByProgram.get(program.id) ?? wasiTarget
    const rawWasmPath = matchRawWasmPath(program.id, options.rawRoutes, target)
    const destWasmPath = join(replayDir, program.wasmPath)
    mkdirSync(dirname(destWasmPath), { recursive: true })
    const producerReceiptPath =
      options.family === FAMILY.PYTHON
        ? resolve(options.packageRoot, dirname(program.wasmPath), PYTHON_CONTRACT.producerFilename)
        : undefined
    stageProgram(
      rawWasmPath,
      destWasmPath,
      verificationForProgram(options.family, target),
      producerReceiptPath,
      {
        prepare: wasmPreparation,
        emitSymbols: program.symbolsPath !== undefined,
        emitReferences: false,
      },
    )
    replayedPrograms.push(program.id)
    recordReplayedProgramFiles(program, replayDir, replayedFiles)
  }
  return { replayedPrograms, replayedFiles }
}

function verificationForProgram(
  family: OnboardedFamily,
  target: WasiTarget,
): WasiGuestVerification {
  const sdk = process.env.WASI_SDK_PATH
  if (family === FAMILY.GIT_WASI) {
    return sdk
      ? { sdk, profile: "shared", forkProfile: "required" }
      : { profile: "shared", forkProfile: "required" }
  }
  if (family === FAMILY.PYTHON) {
    return sdk
      ? { sdk, profile: "shared", requiredImports: PYTHON_REQUIRED_IMPORTS }
      : { profile: "shared", requiredImports: PYTHON_REQUIRED_IMPORTS }
  }
  if (target === WASI_THREADS_TARGET) {
    return sdk ? { sdk, profile: "shared", target } : { profile: "shared", target }
  }
  return sdk ? { sdk, profile: "shared" } : { profile: "shared" }
}

/**
 * End-to-end offline corresponding-source + hydration + archived Wafflify Wasm-transformer
 * parity gate for a qualified family. Builds the family's corresponding-source archive,
 * hydrates it offline with pinned wasi-libc sysroots, replays `stageProgram` using the
 * archived Wasm transformer across every program in the family, and asserts byte-for-byte
 * equality of the complete admitted output set.
 */
export async function verifyFamilyOfflineProof(
  options: FamilyOfflineProofOptions,
): Promise<FamilyOfflineProofResult> {
  const sdkCacheDir = options.sdkCacheDir ?? defaultSdkCacheDir(options.repoRoot)
  const sdkArchivesDir = join(sdkCacheDir, "archives")
  const wasiLibcDir = options.wasiLibcArchiveDir ?? defaultWasiLibcArchiveDir(options.repoRoot)
  const runtimeTarballBytes = readCachedSdkDependencyBytes(
    sdkArchivesDir,
    `runtime-${options.lock.runtime.version}-${options.lock.runtime.sha256}.tgz`,
    options.lock.runtime.bytes,
    options.lock.runtime.sha256,
    "@waffle-os/runtime",
  )
  const wafflifyArchiveBytes = readCachedSdkDependencyBytes(
    sdkArchivesDir,
    `${options.lock.wafflify.sha256}-${options.lock.wafflify.filename}`,
    options.lock.wafflify.bytes,
    options.lock.wafflify.sha256,
    "wafflify CLI",
  )

  const libcPin = options.sdk.tooling.readWasiLibcPin(options.sdk.inputs.root)
  const libcSourceArchiveBytes = await readVerifiedLibcArchive(
    options.sdk,
    wasiLibcDir,
    libcPin.sourceUrl,
    libcPin.sourceAsset,
    libcPin.sourceSha256,
  )
  const requiredTargets = requiredTargetsForFamily(options.family)
  const sysrootArchivesByTarget = new Map<WasiTarget, Uint8Array>()
  for (const target of requiredTargets) {
    const sysroot = libcPin.sysroots[target]
    const bytes = await readVerifiedLibcArchive(
      options.sdk,
      wasiLibcDir,
      sysroot.url,
      sysroot.asset,
      sysroot.sha256,
    )
    sysrootArchivesByTarget.set(target, bytes)
  }

  const extraEntries =
    options.family === FAMILY.PYTHON
      ? buildPythonUpstreamExtraEntries(options.upstreamArchiveDir)
      : []

  const commitTree = execFileSync(
    "git",
    ["rev-parse", "--verify", `${options.sourceCommit}^{tree}`],
    {
      cwd: options.repoRoot,
      encoding: "utf8",
    },
  ).trim()
  const trackedPaths = resolveTrackedPathsForFamily(options.repoRoot, options.family)
  const built = buildCorrespondingSourceArchive({
    repoRoot: options.repoRoot,
    family: options.family,
    assetBase: "https://packages.waffleos.dev/v1/program-releases/offline-check/sources/",
    sourceCommit: options.sourceCommit,
    sourceTree: commitTree,
    lock: options.lock,
    runtimeTarballBytes,
    wafflifyArchiveBytes,
    spdx: options.spdx,
    publicArtifacts: options.publicArtifacts,
    trackedPaths,
    extraEntries,
  })

  const hydrated = prepareExtractedOfflineBuild({
    archiveBytes: built.archiveBytes,
    receipt: built.receipt,
    lock: options.lock,
    libcSourceArchiveBytes,
    sysrootArchivesByTarget,
    expectedPaths: built.receipt.includedPaths,
  })
  const replayDir = mkdtempSync(join(tmpdir(), `waffle-offline-replay-${options.family}-`))
  try {
    if (options.family === FAMILY.PYTHON) {
      const archivedPythonPath = join(hydrated.root, PYTHON_UPSTREAM_ARCHIVE_ENTRY)
      assert.ok(
        existsSync(archivedPythonPath),
        `Hydrated offline build missing archived CPython upstream ${PYTHON_UPSTREAM_ARCHIVE_ENTRY}`,
      )
      assert.equal(
        sha256Hex(readFileSync(archivedPythonPath)),
        PYTHON_UPSTREAM_ARCHIVE.sha256,
        "Hydrated CPython upstream archive sha256 mismatch",
      )
    }

    const wasmPreparation = await hydrated.loadArchivedWafflifyWasm()
    const { replayedPrograms, replayedFiles } = stageReplayedPrograms(
      options,
      wasmPreparation,
      replayDir,
    )

    // Compare the COMPLETE admitted output set: every non-.gz artifact (including prepared .wasm,
    // -program.json, .wasm.br, -symbols.json, notices, python-build.json, and python-stdlib.tgz)
    // must match byte-for-byte; .gz companions may use Node vs Bun zlib encoders across runners,
    // so they must exist at the exact paths and decode to byte-identical payload bytes.
    const expectedFiles = new Map<string, Uint8Array>()
    for (const relPath of options.admitted.files) {
      const srcPath = resolve(options.packageRoot, relPath)
      const expectedBytes = readFileSync(srcPath)
      if (replayedFiles.has(relPath) && relPath.endsWith(".gz")) {
        const replayedGzPath = join(replayDir, relPath)
        assert.ok(existsSync(replayedGzPath), `Replayed offline build missing ${relPath}`)
        const replayedGzBytes = readFileSync(replayedGzPath)
        assert.ok(
          gunzipSync(replayedGzBytes).equals(gunzipSync(expectedBytes)),
          `Replayed gzip companion ${relPath} decoded bytes disagree with admitted output`,
        )
        expectedFiles.set(relPath, replayedGzBytes)
        continue
      }
      expectedFiles.set(relPath, expectedBytes)
      if (!replayedFiles.has(relPath)) {
        const destPath = join(replayDir, relPath)
        mkdirSync(dirname(destPath), { recursive: true })
        copyFileSync(srcPath, destPath)
      }
    }
    verifyReconstructedPathSet(expectedFiles, replayDir)

    return {
      archiveFilename: built.receipt.archiveFilename,
      archiveSha256: built.receipt.archiveSha256,
      archiveBytes: built.receipt.archiveBytes,
      replayedPrograms,
      verifiedOutputCount: expectedFiles.size,
    }
  } finally {
    hydrated.dispose()
    rmSync(replayDir, { recursive: true, force: true })
  }
}
