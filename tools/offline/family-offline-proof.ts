import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import {
  WASI_THREADS_TARGET,
  validatePreparedProgram,
  wasiTarget,
  type TarEntry,
  type WasiGuestVerification,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import { FAMILY_LICENSE_METADATA, readFamilyInventory } from "../family-spec.ts"
import { guestVerification, findLinkedRoute, type LinkedRoute } from "../linked-artifacts.ts"
import { PYTHON_REQUIRED_IMPORTS } from "../linked-imports/programs.ts"
import type { AdmittedFamilyResult } from "../program-admission.ts"
import type { PackageSpdxClosure } from "../program-license-closure.ts"
import { verifyBtopCxxLicenses, verifyBtopNotices } from "../notices/btop.ts"
import { wasiLibcNoticePaths } from "../notices/library-notices.ts"
import { noticeFile } from "../program-notices.ts"
import {
  buildCorrespondingSourceArchive,
  filesUnlikeCommit,
  prepareExtractedOfflineBuild,
  requiredTargetsForFamily,
  verifyReconstructedPathSet,
  type CorrespondingSourceReceipt,
  type HydratedOfflineBuild,
  type PublicArtifactSummary,
} from "../program-source-archive.ts"
import { crateArchiveEntries } from "./crate-archives.ts"
import { prepareConfigReplay, type SingleFilePayloadReplay } from "./config-payload.ts"
import { requiresCxxSysroot } from "./sysroot-archives.ts"
import { requiredSourceInputsForFamily } from "../staged-cache/program-key.ts"
import { describePayloadArchive } from "../payloads/archive.ts"
import {
  PYTHON_PRODUCER_FILENAME,
  PYTHON_STDLIB_FILENAME,
  verifyPythonProducerReceipt,
} from "../payloads/python-descriptor.ts"
import { FAMILY, isConfigFamily, type KnownFamily } from "../release-schema.ts"
import {
  readCacheFileSafe,
  readPinnedUpstreamArchive,
  sha256Hex,
  writeCacheFileAtomic,
} from "../runtime-bootstrap.ts"
import type { WaffleSdkLock } from "../sdk-lock.ts"
import {
  OFFLINE_REBUILD_ENV_VALUES,
  resolveRawRouteForProgram,
  runOfflineRawRebuild,
  stripTokens,
  type NetworkNamespaceProbe,
  type OfflineRawRebuildCallback,
  type OfflineRawRebuildContext,
  type OfflineRebuildProgramTarget,
  type RawRouteInput,
  type RebuiltRawArtifactSummary,
} from "./offline-raw-rebuild.ts"
import {
  pinnedUpstreamArchivesForReleaseFamily,
  upstreamArchiveEntryPath,
  type PinnedUpstreamArchive,
} from "./upstream-archives.ts"
import { usualForks } from "../threads/usual-forks.ts"
import { defaultSdkCacheDir, type VerifiedInstalledSdk } from "../wafflify-cli.ts"

export {
  OFFLINE_REBUILD_ENV_VALUES,
  type OfflineRawRebuildCallback,
  type OfflineRawRebuildContext,
  type OfflineRebuildProgramTarget,
  type RawRouteInput,
  type RebuiltRawArtifactSummary,
}

const REPLAY_RUNNER = {
  BUN: "bun",
  NODE: "node",
} as const

type ReplayRunnerKind = (typeof REPLAY_RUNNER)[keyof typeof REPLAY_RUNNER]

const BUN_BUILT_FAMILIES = new Set<KnownFamily>([
  FAMILY.BLENDER,
  FAMILY.COREUTILS,
  FAMILY.FINDUTILS,
])
const EVIDENCE_JSON_PATTERN = /\.(?:sizes|source)\.json$/
/** Below the root of the archived source. */
const REPLAY_SCRIPT = "tools/offline/replay-stage-program.ts"

export interface FamilyOfflineProofOptions {
  readonly repoRoot: string
  readonly family: KnownFamily
  readonly packageRoot: string
  readonly sourceCommit: string
  readonly lock: WaffleSdkLock
  readonly sdk: VerifiedInstalledSdk
  readonly spdx: PackageSpdxClosure
  readonly publicArtifacts: readonly PublicArtifactSummary[]
  readonly admitted: AdmittedFamilyResult
  readonly rawRoutes: readonly RawRouteInput[]
  readonly rebuildRaw?: OfflineRawRebuildCallback
  /** A folder with archives of crates that the source archive has to contain. */
  readonly crateArchives?: string
  readonly probeNetworkNamespace?: NetworkNamespaceProbe
  readonly evidenceDir?: string
  readonly sdkCacheDir?: string
  readonly wasiLibcArchiveDir?: string
  readonly upstreamArchiveDir?: string
  readonly replayRunner?: ReplayRunnerKind
  readonly verificationOverride?: WasiGuestVerification
}

export interface FamilyOfflineProofResult {
  readonly archiveFilename: string
  readonly archiveSha256: string
  readonly archiveBytes: number
  readonly archiveData: Buffer
  readonly receipt: CorrespondingSourceReceipt
  readonly replayedPrograms: readonly string[]
  readonly rebuiltRawPrograms: readonly RebuiltRawArtifactSummary[]
  readonly verifiedOutputCount: number
}

function defaultWasiLibcArchiveDir(repoRoot: string): string {
  return resolve(repoRoot, ".waffle-cache", "wasi-libc", "archives")
}

export function defaultReplayRunnerForFamily(family: KnownFamily): ReplayRunnerKind {
  return BUN_BUILT_FAMILIES.has(family) ? REPLAY_RUNNER.BUN : REPLAY_RUNNER.NODE
}

function resolveExecutableForRunner(kind: ReplayRunnerKind): string {
  if (kind === REPLAY_RUNNER.BUN) {
    return typeof Bun !== "undefined" ? process.execPath : "bun"
  }
  if (typeof Bun === "undefined") return process.execPath
  const located = execFileSync("which", ["node"], { encoding: "utf8" }).trim()
  assert.ok(located.length > 0, "Provisioned node executable is required for offline replay")
  return located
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

function sourcePathsForFamily(family: KnownFamily): string[] {
  const { requiredFiles, requiredTrees, requiredTrackedPrefixes } =
    requiredSourceInputsForFamily(family)
  const paths = new Set<string>([`packages/${family}`])
  for (const file of requiredFiles) paths.add(file)
  for (const tree of requiredTrees) paths.add(tree)
  for (const prefix of requiredTrackedPrefixes) {
    paths.add(prefix.endsWith("/") ? prefix.slice(0, -1) : prefix)
  }
  return Array.from(paths)
}

/**
 * Refuses a checkout whose sources of the family are not exactly those of `sourceCommit`. The proof's
 * own code, its tables and its pins are among them, so after this the checkout is the archived source.
 */
export function assertFamilySourcesCommitted(
  repoRoot: string,
  family: KnownFamily,
  sourceCommit: string,
): void {
  const head = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim()
  assert.ok(
    head === sourceCommit,
    `The proof of ${family} is for commit ${sourceCommit}, but the checkout is at ${head}`,
  )
  const differing = filesUnlikeCommit(repoRoot, sourceCommit, sourcePathsForFamily(family))
  assert.ok(
    differing.length === 0,
    `The proof of ${family} needs its sources as commit ${sourceCommit} has them. Commit or remove:\n${differing.join("\n")}`,
  )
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

export function buildUpstreamArchiveExtraEntries(
  repoRoot: string,
  family: KnownFamily,
  upstreamArchiveDir: string | undefined,
): { readonly archives: readonly PinnedUpstreamArchive[]; readonly entries: readonly TarEntry[] } {
  const archives = pinnedUpstreamArchivesForReleaseFamily(family, repoRoot)
  if (archives.length === 0) return { archives: [], entries: [] }
  assert.ok(
    upstreamArchiveDir !== undefined && upstreamArchiveDir.trim().length > 0,
    `Offline proof for ${family} requires WAFFLE_UPSTREAM_ARCHIVE_DIR with verified pinned upstream archives`,
  )
  const entries = archives.map((archive) => {
    const bytes = readPinnedUpstreamArchive(upstreamArchiveDir, archive)
    return {
      path: upstreamArchiveEntryPath(archive.sha256),
      bytes: Buffer.from(bytes),
      mode: 0o644,
    }
  })
  return { archives, entries }
}

function verifyHydratedUpstreamArchives(
  hydratedRoot: string,
  archives: readonly PinnedUpstreamArchive[],
): void {
  if (archives.length === 0) return
  const hydratedUpstreamDir = join(hydratedRoot, "upstream")
  for (const archive of archives) {
    const hydratedBytes = readPinnedUpstreamArchive(hydratedUpstreamDir, archive)
    assert.equal(
      hydratedBytes.byteLength,
      archive.bytes,
      `Hydrated upstream archive byte length mismatch for ${archive.label}`,
    )
    assert.equal(
      sha256Hex(hydratedBytes),
      archive.sha256,
      `Hydrated upstream archive sha256 mismatch for ${archive.label}`,
    )
  }
}

/**
 * Resolve the exact raw Wasm path for `(family, programId, target)` using canonical linked-route
 * metadata (`routeId`, exact `target`, and `resolveCanonicalCommandForRoute` aliases).
 */
export function resolveRawWasmPathForProgram(
  family: KnownFamily,
  programId: string,
  target: WasiTarget,
  rawRoutes: readonly RawRouteInput[],
): string {
  return resolveRawRouteForProgram(family, programId, target, rawRoutes).wasmPath
}

function routeForProgram(family: KnownFamily, program: string, target: WasiTarget): LinkedRoute {
  const route = findLinkedRoute(family, program, target)
  assert.ok(route, `Missing route for ${family}/${program}`)
  return route
}

function verificationForProgram(family: KnownFamily, route: LinkedRoute): WasiGuestVerification {
  return {
    ...guestVerification(route),
    sdk: process.env.WASI_SDK_PATH,
    ...(family === FAMILY.PYTHON ? { requiredImports: PYTHON_REQUIRED_IMPORTS } : {}),
  }
}

function expectedReplayedPathsForProgram(
  program: AdmittedFamilyResult["programs"][number],
  boundSymbols: ReadonlySet<string>,
): string[] {
  const paths = [
    program.wasmPath,
    program.derivationPath,
    ...program.companions.map((companion) => companion.path),
    ...program.copies.flatMap((file) =>
      [file.wasmPath].concat(file.companions.map((companion) => companion.path)),
    ),
  ]
  if (!program.symbolsPath) return paths
  paths.push(program.symbolsPath)
  for (const suffix of [".gz", ".br"] as const) {
    const companionPath = `${program.symbolsPath}${suffix}`
    if (boundSymbols.has(companionPath)) paths.push(companionPath)
  }
  return paths
}

function collectExpectedReplayedFiles(options: FamilyOfflineProofOptions): {
  readonly expectedReplayedFiles: Map<string, Uint8Array>
  readonly replayedPrograms: string[]
} {
  const expectedReplayedFiles = new Map<string, Uint8Array>()
  const replayedPrograms: string[] = []
  for (const program of options.admitted.programs) {
    replayedPrograms.push(program.id)
    const relPaths = expectedReplayedPathsForProgram(program, options.admitted.boundSymbols)
    for (const relPath of relPaths) {
      expectedReplayedFiles.set(relPath, readFileSync(resolve(options.packageRoot, relPath)))
    }
  }
  return { expectedReplayedFiles, replayedPrograms }
}

function resolveCheckoutRawWasmPaths(
  options: FamilyOfflineProofOptions,
  targetByProgram: ReadonlyMap<string, WasiTarget>,
): ReadonlyMap<string, string> {
  const paths = new Map<string, string>()
  for (const program of options.admitted.programs) {
    const target = targetByProgram.get(program.id) ?? wasiTarget
    const rawWasmPath = resolveRawWasmPathForProgram(
      options.family,
      program.id,
      target,
      options.rawRoutes,
    )
    paths.set(program.id, rawWasmPath)
  }
  return paths
}

function runArchivedStageProgramReplay(params: {
  readonly options: FamilyOfflineProofOptions
  readonly targetByProgram: ReadonlyMap<string, WasiTarget>
  readonly rawWasmPathByProgram: ReadonlyMap<string, string>
  readonly hydrated: HydratedOfflineBuild
  readonly replayDir: string
  readonly payload?: SingleFilePayloadReplay
  readonly specDir: string
  readonly env: NodeJS.ProcessEnv
}): void {
  const { options, targetByProgram, rawWasmPathByProgram, hydrated, replayDir, specDir } = params
  const programs = options.admitted.programs.map((program) => {
    const target = targetByProgram.get(program.id) ?? wasiTarget
    const rawWasmPath = rawWasmPathByProgram.get(program.id)
    assert.ok(rawWasmPath, `Missing raw Wasm path for ${options.family}/${program.id}`)
    const producerReceiptPath =
      options.family === FAMILY.PYTHON
        ? resolve(options.packageRoot, dirname(program.wasmPath), PYTHON_PRODUCER_FILENAME)
        : undefined
    const route = routeForProgram(options.family, program.id, target)
    return {
      id: program.id,
      usualForks: usualForks(program.id, hydrated.root),
      rawWasmPath,
      destWasmPath: join(replayDir, program.wasmPath),
      verification: options.verificationOverride ?? verificationForProgram(options.family, route),
      optimizationLevel: route.optimizationLevel,
      oneCallerInlineMaxNodes: route.oneCallerInlineMaxNodes,
      ...(producerReceiptPath ? { producerReceiptPath } : {}),
      emitSymbols: program.symbolsPath !== undefined,
    }
  })
  const specPath = join(specDir, "replay-spec.json")
  const { runtimeDir } = hydrated
  writeFileSync(specPath, JSON.stringify({ runtimeDir, programs, payload: params.payload }))
  const runnerKind = options.replayRunner ?? defaultReplayRunnerForFamily(options.family)
  const executable = resolveExecutableForRunner(runnerKind)
  // The build has already kept its program with names there, and a second one is refused.
  const env = { ...params.env, WAFFLE_NAMED_PROGRAMS_DIR: undefined }
  execFileSync(executable, [join(hydrated.root, REPLAY_SCRIPT), specPath], {
    cwd: hydrated.root,
    env,
    stdio: "inherit",
    maxBuffer: 32 * 1024 * 1024,
  })
}

function publicFilenameForAdmitted(family: KnownFamily, relPath: string): string {
  const base = basename(relPath)
  if (base === "THIRD_PARTY_NOTICES.txt" || base.endsWith(".NOTICES.txt")) {
    return `${family}-NOTICES.txt`
  }
  return base
}

function assertPublicArtifactBinding(
  family: KnownFamily,
  relPath: string,
  bytes: Uint8Array,
  publicByFilename: ReadonlyMap<string, PublicArtifactSummary>,
): void {
  const base = basename(relPath)
  if (EVIDENCE_JSON_PATTERN.test(base)) return
  const publicName = publicFilenameForAdmitted(family, relPath)
  const declared = publicByFilename.get(publicName)
  assert.ok(declared, `Admitted file "${relPath}" (${publicName}) missing from publicArtifacts`)
  assert.equal(
    bytes.byteLength,
    declared.bytes,
    `Public artifact byte length mismatch for ${publicName}`,
  )
  assert.equal(
    sha256Hex(bytes),
    declared.sha256,
    `Public artifact SHA-256 mismatch for ${publicName}`,
  )
}

function verifyPythonPassThroughBinding(
  options: FamilyOfflineProofOptions,
  replayDir: string,
  passThroughBytes: ReadonlyMap<string, Uint8Array>,
): void {
  const pythonProgram = options.admitted.programs.find((entry) => entry.id === FAMILY.PYTHON)
  assert.ok(pythonProgram, "Python offline proof missing admitted python program")
  const prefix =
    dirname(pythonProgram.wasmPath) === "." ? "" : `${dirname(pythonProgram.wasmPath)}/`
  const producerRel = `${prefix}${PYTHON_PRODUCER_FILENAME}`
  const stdlibRel = `${prefix}${PYTHON_STDLIB_FILENAME}`
  const producerBytes = passThroughBytes.get(producerRel)
  const stdlibBytes = passThroughBytes.get(stdlibRel)
  assert.ok(producerBytes, `Python pass-through missing ${producerRel}`)
  assert.ok(stdlibBytes, `Python pass-through missing ${stdlibRel}`)

  // Cryptographically verify python-build.json + python-stdlib.tgz against each other.
  const producerDir = resolve(options.packageRoot, dirname(producerRel))
  const verifiedProducer = verifyPythonProducerReceipt(producerDir, producerBytes)
  assert.equal(
    sha256Hex(stdlibBytes),
    verifiedProducer.descriptor.compressedSha256,
    "Python pass-through stdlib sha256 disagrees with verified producer receipt",
  )

  // Cryptographically bind python-build.json to the freshly replayed python-program.json and python.wasm.
  const replayedWasm = readFileSync(join(replayDir, pythonProgram.wasmPath))
  const replayedDerivation: unknown = JSON.parse(
    readFileSync(join(replayDir, pythonProgram.derivationPath), "utf8"),
  )
  validatePreparedProgram(replayedDerivation, replayedWasm, producerBytes)
}

function verifyEvidencePassThrough(
  options: FamilyOfflineProofOptions,
  relPath: string,
  bytes: Uint8Array,
  hydratedRoot: string,
): void {
  const admittedDigest = options.admitted.fileDigests.get(relPath)
  assert.ok(admittedDigest, `Admitted file digest missing for evidence "${relPath}"`)
  assert.equal(
    bytes.byteLength,
    admittedDigest.bytes,
    `Evidence byte length drifted since admission for ${relPath}`,
  )
  assert.equal(
    sha256Hex(bytes),
    admittedDigest.sha256,
    `Evidence SHA-256 drifted since admission for ${relPath}`,
  )
  if (options.evidenceDir) {
    const bundledPath = join(options.evidenceDir, basename(relPath))
    assert.ok(
      existsSync(bundledPath),
      `Bundled evidence directory missing admitted evidence file ${basename(relPath)}`,
    )
    const bundledBytes = readFileSync(bundledPath)
    assert.equal(
      bundledBytes.byteLength,
      admittedDigest.bytes,
      `Bundled evidence byte length mismatch for ${relPath}`,
    )
    assert.equal(
      sha256Hex(bundledBytes),
      admittedDigest.sha256,
      `Bundled evidence SHA-256 mismatch for ${relPath}`,
    )
  }
  const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"))
  assert.ok(
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
    `Pass-through evidence ${relPath} must be a JSON object`,
  )
  if (!basename(relPath).endsWith(".source.json")) return
  const hydratedLockPath = join(hydratedRoot, "packages", options.family, "sources.lock.json")
  assert.ok(
    existsSync(hydratedLockPath),
    `Hydrated source archive missing packages/${options.family}/sources.lock.json`,
  )
  const hydratedLockBytes = readFileSync(hydratedLockPath)
  assert.equal(
    sha256Hex(bytes),
    sha256Hex(hydratedLockBytes),
    `Source evidence ${relPath} differs from hydrated packages/${options.family}/sources.lock.json`,
  )
}

function verifyCompleteInventoryAgainstAdmitted(
  options: FamilyOfflineProofOptions,
  expectedReplayedFiles: ReadonlyMap<string, Uint8Array>,
  replayDir: string,
  hydratedRoot: string,
  manifestPublicArtifacts: readonly PublicArtifactSummary[],
): number {
  const publicByFilename = new Map(manifestPublicArtifacts.map((item) => [item.filename, item]))

  // 1. Every replayed file must match the freshly emitted replayDir byte-for-byte (no copying, no gzip substitution).
  verifyReconstructedPathSet(expectedReplayedFiles, replayDir)
  for (const [relPath, bytes] of expectedReplayedFiles) {
    assertPublicArtifactBinding(options.family, relPath, bytes, publicByFilename)
  }

  // 2. Every remaining file in admitted.files must be an explicitly allowed pass-through input.
  const admittedPayloadByPath = new Map(
    options.admitted.payloads.map((payload) => [payload.path, payload]),
  )
  const passThroughBytes = new Map<string, Uint8Array>()
  const noticeInputs: { readonly path: string; readonly text: string }[] = []
  for (const relPath of options.admitted.files) {
    if (expectedReplayedFiles.has(relPath)) continue
    const base = basename(relPath)
    const bytes = readFileSync(resolve(options.packageRoot, relPath))
    const isNotice = noticeFile.test(relPath)
    const isEvidence = EVIDENCE_JSON_PATTERN.test(base)
    const isPythonProducer = options.family === FAMILY.PYTHON && base === PYTHON_PRODUCER_FILENAME
    const admittedPayload = admittedPayloadByPath.get(relPath)
    assert.ok(
      isNotice || isEvidence || isPythonProducer || admittedPayload !== undefined,
      `Unexpected non-replayed admitted artifact "${relPath}" in ${options.family} offline proof`,
    )
    if (admittedPayload !== undefined) {
      const described = describePayloadArchive(bytes, relPath)
      assert.deepEqual(
        described.descriptor,
        admittedPayload.descriptor,
        `Payload archive "${relPath}" drifted since admission`,
      )
    }
    if (isEvidence) verifyEvidencePassThrough(options, relPath, bytes, hydratedRoot)
    if (isNotice) noticeInputs.push({ path: relPath, text: bytes.toString("utf8") })
    assertPublicArtifactBinding(options.family, relPath, bytes, publicByFilename)
    passThroughBytes.set(relPath, bytes)
  }

  if (noticeInputs.length > 0) {
    wasiLibcNoticePaths(noticeInputs, `Offline proof pass-through notices for ${options.family}`)
  }
  if (options.family === FAMILY.BTOP) {
    assert.equal(noticeInputs.length, 1, "btop requires exactly one notices file")
    verifyBtopNotices(join(hydratedRoot, "packages", options.family), noticeInputs[0]!.text)
  }
  if (options.family === FAMILY.PYTHON) {
    verifyPythonPassThroughBinding(options, replayDir, passThroughBytes)
  }

  const totalVerified = expectedReplayedFiles.size + passThroughBytes.size
  assert.equal(
    totalVerified,
    options.admitted.files.length,
    "Offline proof file partition disagrees with complete admitted file inventory",
  )
  return totalVerified
}

function verifyConfigInputsForReplay(
  options: FamilyOfflineProofOptions,
  hydrated: HydratedOfflineBuild,
  replayDir: string,
  expectedReplayedFiles: Map<string, Uint8Array>,
): SingleFilePayloadReplay | undefined {
  if (!isConfigFamily(options.family)) return
  const archivedPackage = join(hydrated.root, "packages", options.family)
  if (options.family === FAMILY.BTOP) {
    const sysroot = hydrated.sysroots.get(WASI_THREADS_TARGET)
    assert.ok(sysroot, "btop requires the threads sysroot")
    verifyBtopCxxLicenses(archivedPackage, sysroot)
  }
  const publicByFilename = new Map(
    hydrated.manifest.publicArtifacts.map((item) => [item.filename, item]),
  )
  const { packageLicenseFiles, extraLicenseFiles } = FAMILY_LICENSE_METADATA[options.family]
  for (const copy of packageLicenseFiles.concat(extraLicenseFiles)) {
    const bytes = readFileSync(join(archivedPackage, copy.sourceRelative))
    assertPublicArtifactBinding(options.family, copy.publicFilename, bytes, publicByFilename)
  }
  return prepareConfigReplay(
    options.family,
    options.packageRoot,
    options.admitted,
    archivedPackage,
    replayDir,
    expectedReplayedFiles,
  )
}

/**
 * End-to-end offline corresponding-source + hydration + archived Wafflify Wasm-transformer
 * parity gate for a qualified family. Builds the family's corresponding-source archive (including
 * pinned upstream release archives for archive-backed families), hydrates it offline with pinned
 * wasi-libc sysroots, exercises the real offline upstream-archive reader, replays `stageProgram`
 * under the matching producer runtime using the archived Wasm transformer, and verifies exact
 * byte-for-byte equality across replayed outputs plus independent cryptographic binding of all
 * pass-through artifacts against the complete admitted inventory.
 *
 * Only a family with `rebuildRaw` compiles its program again from the archive. For the others, such
 * as Blender, the replay starts from the program this checkout linked. It proves the staging step and
 * the archive's contents, not that the archived source compiles to that program.
 */
export async function verifyFamilyOfflineProof(
  options: FamilyOfflineProofOptions,
): Promise<FamilyOfflineProofResult> {
  assertFamilySourcesCommitted(options.repoRoot, options.family, options.sourceCommit)
  // Validate pinned upstream archives before anything else is read, so missing ones fail immediately.
  const { archives: upstreamArchives, entries: extraEntries } = buildUpstreamArchiveExtraEntries(
    options.repoRoot,
    options.family,
    options.upstreamArchiveDir,
  )

  if (isConfigFamily(options.family)) {
    assert.ok(
      options.rebuildRaw,
      `${options.family} requires an offline raw rebuild from corresponding source`,
    )
  }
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
  const cxxSysrootArchivesByTarget = new Map<WasiTarget, Uint8Array>()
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
    if (!requiresCxxSysroot(options.family)) continue
    const cxx = libcPin.cxxSysroots[target]
    cxxSysrootArchivesByTarget.set(
      target,
      await readVerifiedLibcArchive(options.sdk, wasiLibcDir, cxx.url, cxx.asset, cxx.sha256),
    )
  }

  const commitTree = execFileSync(
    "git",
    ["rev-parse", "--verify", `${options.sourceCommit}^{tree}`],
    {
      cwd: options.repoRoot,
      encoding: "utf8",
    },
  ).trim()
  const trackedPaths = sourcePathsForFamily(options.family)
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
    extraEntries: extraEntries.concat(crateArchiveEntries(options.crateArchives)),
  })

  const hydrated = prepareExtractedOfflineBuild({
    archiveBytes: built.archiveBytes,
    receipt: built.receipt,
    lock: options.lock,
    libcSourceArchiveBytes,
    sysrootArchivesByTarget,
    cxxSysrootArchivesByTarget,
    expectedPaths: built.receipt.includedPaths,
  })
  const replayScratch = mkdtempSync(join(tmpdir(), `waffle-offline-replay-${options.family}-`))
  const replayDir = join(replayScratch, "out")
  try {
    verifyHydratedUpstreamArchives(hydrated.root, upstreamArchives)

    const inventory = readFamilyInventory(hydrated.root, options.family)
    const targetByProgram = new Map<string, WasiTarget>(
      inventory.programs.map((entry) => [entry.id, entry.target]),
    )
    const { expectedReplayedFiles, replayedPrograms } = collectExpectedReplayedFiles(options)

    const payload = verifyConfigInputsForReplay(options, hydrated, replayDir, expectedReplayedFiles)

    let rawWasmPathByProgram: ReadonlyMap<string, string>
    let rebuiltRawPrograms: readonly RebuiltRawArtifactSummary[] = []
    let replayEnv = stripTokens(process.env)

    if (options.rebuildRaw) {
      const rebuilt = await runOfflineRawRebuild({
        family: options.family,
        hydratedRoot: hydrated.root,
        runtimeDir: hydrated.runtimeDir,
        wafflifyArchivePath: hydrated.wafflifyArchivePath,
        sysroots: hydrated.sysroots,
        ...(upstreamArchives.length > 0
          ? { upstreamArchiveDir: join(hydrated.root, "upstream") }
          : {}),
        upstreamArchives,
        outputDir: join(replayScratch, "raw"),
        scratchDir: join(replayScratch, "tmp"),
        admittedPrograms: options.admitted.programs,
        targetByProgram,
        defaultTarget: wasiTarget,
        expectedRawRoutes: options.rawRoutes,
        rebuildRaw: options.rebuildRaw,
        ...(options.probeNetworkNamespace
          ? { probeNetworkNamespace: options.probeNetworkNamespace }
          : {}),
      })
      rawWasmPathByProgram = rebuilt.rawWasmPathByProgram
      rebuiltRawPrograms = rebuilt.rebuiltRawPrograms
      replayEnv = rebuilt.offlineEnv
    } else {
      rawWasmPathByProgram = resolveCheckoutRawWasmPaths(options, targetByProgram)
    }

    runArchivedStageProgramReplay({
      options,
      targetByProgram,
      rawWasmPathByProgram,
      hydrated,
      replayDir,
      payload,
      specDir: replayScratch,
      env: replayEnv,
    })
    const verifiedOutputCount = verifyCompleteInventoryAgainstAdmitted(
      options,
      expectedReplayedFiles,
      replayDir,
      hydrated.root,
      hydrated.manifest.publicArtifacts,
    )

    return {
      archiveFilename: built.receipt.archiveFilename,
      archiveSha256: built.receipt.archiveSha256,
      archiveBytes: built.receipt.archiveBytes,
      archiveData: built.archiveBytes,
      receipt: built.receipt,
      replayedPrograms,
      rebuiltRawPrograms,
      verifiedOutputCount,
    }
  } finally {
    hydrated.dispose()
    rmSync(replayScratch, { recursive: true, force: true })
  }
}
