import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import {
  WASI_THREADS_TARGET,
  createDeterministicTarGz,
  readDeterministicTarGzEntries,
  wasiTarget,
  type TarEntry,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import type { PackageSpdxClosure } from "./program-license-closure.ts"
import type { CanonicalFamily } from "./release-schema.ts"
import {
  assertNoSymlinkPath,
  extractNpmTarGzFiles,
  type VerifiedRuntimeTarball,
} from "./runtime-bootstrap.ts"
import type { WaffleSdkLock } from "./sdk-lock.ts"

export const CORRESPONDING_SOURCE_SCHEMA = "waffle-corresponding-source/1"

const EXCLUDED_PUBLIC_BASENAMES = new Set([
  "SHA256SUMS",
  "SOURCE-SHA256SUMS",
  "program-release.json",
  "catalog.json",
])
const SOURCE_ARCHIVE_BASENAME = /^[a-z0-9-]+-source-[0-9a-f]{64}\.tar\.gz$/
const HEX_40 = /^[0-9a-f]{40}$/
const HEX_64 = /^[0-9a-f]{64}$/

export interface PublicArtifactSummary {
  readonly path: string
  readonly filename: string
  readonly bytes: number
  readonly sha256: string
  readonly mediaType: string
}

export interface CorrespondingSourceReceipt {
  readonly schema: typeof CORRESPONDING_SOURCE_SCHEMA
  readonly family: CanonicalFamily
  readonly sourceCommit: string
  readonly sourceTree: string
  readonly kernelCommit: string
  readonly runtimeVersion: string
  readonly runtimeSha256: string
  readonly wafflifyTag: string
  readonly wafflifySha256: string
  readonly targets: readonly WasiTarget[]
  readonly archiveFilename: string
  readonly archiveUrl: string
  readonly archiveBytes: number
  readonly archiveSha256: string
  readonly manifestSha256: string
  readonly spdxEffective: string
  readonly spdxPolicy: PackageSpdxClosure["policy"]
  readonly publicArtifacts: readonly PublicArtifactSummary[]
  readonly includedPaths: readonly string[]
}

export interface BuildSourceArchiveOptions {
  readonly repoRoot: string
  readonly family: CanonicalFamily
  readonly assetBase: string
  readonly sourceCommit: string
  readonly sourceTree: string
  readonly lock: WaffleSdkLock
  readonly runtimeTarballBytes: Uint8Array
  readonly wafflifyArchiveBytes: Uint8Array
  readonly targets: readonly WasiTarget[]
  readonly spdx: PackageSpdxClosure
  readonly publicArtifacts: readonly PublicArtifactSummary[]
  readonly trackedPaths: readonly string[]
  readonly extraEntries?: readonly TarEntry[]
  readonly checkGitTree?: boolean
}

export interface BuiltSourceArchive {
  readonly archiveBytes: Buffer
  readonly receipt: CorrespondingSourceReceipt
  readonly manifestJson: string
}

export interface HydratedOfflineBuild {
  readonly root: string
  readonly runtimeDir: string
  readonly wafflifyArchivePath: string
  readonly sysroots: ReadonlyMap<WasiTarget, string>
  readonly manifest: CorrespondingSourceManifest
  readonly loadArchivedWafflifyWasm: () => Promise<
    Awaited<ReturnType<typeof import("@waffle-os/runtime/tooling").loadWafflifyPreparation>>
  >
  readonly dispose: () => void
}

export interface CorrespondingSourceManifest {
  readonly schema: typeof CORRESPONDING_SOURCE_SCHEMA
  readonly family: CanonicalFamily
  readonly sourceCommit: string
  readonly sourceTree: string
  readonly kernelCommit: string
  readonly runtimeVersion: string
  readonly runtimeSha256: string
  readonly wafflifyTag: string
  readonly wafflifySha256: string
  readonly targets: readonly WasiTarget[]
  readonly spdxEffective: string
  readonly spdxPolicy: PackageSpdxClosure["policy"]
  readonly publicArtifacts: readonly PublicArtifactSummary[]
  readonly files: readonly {
    readonly path: string
    readonly bytes: number
    readonly sha256: string
  }[]
}

export interface PrepareOfflineBuildOptions {
  readonly archiveBytes: Uint8Array
  readonly receipt: CorrespondingSourceReceipt
  readonly lock: WaffleSdkLock
  readonly sysrootsByTarget: ReadonlyMap<WasiTarget, string>
  readonly expectedPaths?: readonly string[]
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function assertSafeRelativeArchivePath(relPath: string): void {
  assert.ok(
    relPath.length > 0 &&
      !isAbsolute(relPath) &&
      !relPath.includes("\\") &&
      !relPath.includes("\0"),
    `Unsafe archive path: "${relPath}"`,
  )
  for (const segment of relPath.split("/")) {
    assert.ok(
      segment.length > 0 && segment !== "." && segment !== "..",
      `Unsafe archive path segment in "${relPath}"`,
    )
  }
}

function assertPublicArtifactsExcludeSelfAndCatalogs(
  artifacts: readonly PublicArtifactSummary[],
): PublicArtifactSummary[] {
  const seen = new Set<string>()
  const normalized: PublicArtifactSummary[] = []
  for (const artifact of artifacts) {
    assert.ok(
      !EXCLUDED_PUBLIC_BASENAMES.has(artifact.filename),
      `Corresponding source manifest must exclude ${artifact.filename}`,
    )
    assert.ok(
      !SOURCE_ARCHIVE_BASENAME.test(artifact.filename),
      `Corresponding source manifest must exclude source archive ${artifact.filename}`,
    )
    assert.ok(!seen.has(artifact.path), `Duplicate public artifact path: ${artifact.path}`)
    seen.add(artifact.path)
    normalized.push(artifact)
  }
  return normalized.toSorted((left, right) => left.path.localeCompare(right.path))
}

function listGitTrackedFiles(repoRoot: string, paths: readonly string[]): string[] {
  const output = execFileSync("git", ["ls-files", "-z", "--"].concat(paths), {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
  return output
    .split("\0")
    .filter((entry) => entry.length > 0)
    .toSorted()
}

function assertGitTreeCompleteness(
  repoRoot: string,
  sourceCommit: string,
  family: CanonicalFamily,
  includedTrackedPaths: readonly string[],
): void {
  const prefix = `packages/${family}/`
  const expectedOutput = execFileSync(
    "git",
    ["ls-tree", "-r", "--name-only", "-z", sourceCommit, "--", prefix],
    {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  )
  const expectedFiles = expectedOutput.split("\0").filter((entry) => entry.length > 0)
  const includedSet = new Set(includedTrackedPaths)
  for (const expected of expectedFiles) {
    assert.ok(
      includedSet.has(expected),
      `Corresponding source archive for ${family} omits tracked tree file: ${expected}`,
    )
  }
}

function normalizeTargets(targets: readonly WasiTarget[]): WasiTarget[] {
  const unique = Array.from(new Set(targets)).toSorted()
  assert.ok(unique.length > 0, "Corresponding source archive must declare at least one WASI target")
  for (const target of unique) {
    assert.ok(
      target === wasiTarget || target === WASI_THREADS_TARGET,
      `Unsupported WASI target in source archive: ${target}`,
    )
  }
  return unique
}

export function buildCorrespondingSourceArchive(
  options: BuildSourceArchiveOptions,
): BuiltSourceArchive {
  assert.ok(HEX_40.test(options.sourceCommit), "sourceCommit must be a 40-char lowercase git sha")
  assert.ok(HEX_40.test(options.sourceTree), "sourceTree must be a 40-char lowercase git tree sha")
  assert.equal(
    options.runtimeTarballBytes.byteLength,
    options.lock.runtime.bytes,
    "runtimeTarballBytes length disagrees with lock",
  )
  assert.equal(
    sha256Hex(options.runtimeTarballBytes),
    options.lock.runtime.sha256,
    "runtimeTarballBytes sha256 disagrees with lock",
  )
  assert.equal(
    options.wafflifyArchiveBytes.byteLength,
    options.lock.wafflify.bytes,
    "wafflifyArchiveBytes length disagrees with lock",
  )
  assert.equal(
    sha256Hex(options.wafflifyArchiveBytes),
    options.lock.wafflify.sha256,
    "wafflifyArchiveBytes sha256 disagrees with lock",
  )

  const targets = normalizeTargets(options.targets)
  const publicArtifacts = assertPublicArtifactsExcludeSelfAndCatalogs(options.publicArtifacts)
  const trackedFiles =
    options.trackedPaths.length > 0
      ? listGitTrackedFiles(options.repoRoot, options.trackedPaths)
      : []
  if (options.checkGitTree) {
    assertGitTreeCompleteness(options.repoRoot, options.sourceCommit, options.family, trackedFiles)
  }

  const entriesByPath = new Map<string, TarEntry>()
  const resolvedRoot = resolve(options.repoRoot)
  for (const relPath of trackedFiles) {
    assertSafeRelativeArchivePath(relPath)
    const fullPath = resolve(resolvedRoot, relPath)
    assert.ok(fullPath.startsWith(resolvedRoot + sep), `Tracked file escapes root: ${relPath}`)
    const stat = lstatSync(fullPath)
    assert.ok(stat.isFile(), `Tracked input must be a regular file: ${relPath}`)
    entriesByPath.set(relPath, {
      path: relPath,
      bytes: readFileSync(fullPath),
      mode: (stat.mode & 0o111) !== 0 ? 0o755 : 0o644,
    })
  }

  const runtimeDepPath = `deps/runtime-${options.lock.runtime.version}.tgz`
  const wafflifyDepPath = `deps/${options.lock.wafflify.filename}`
  entriesByPath.set(runtimeDepPath, {
    path: runtimeDepPath,
    bytes: Buffer.from(options.runtimeTarballBytes),
    mode: 0o644,
  })
  entriesByPath.set(wafflifyDepPath, {
    path: wafflifyDepPath,
    bytes: Buffer.from(options.wafflifyArchiveBytes),
    mode: 0o644,
  })

  for (const extra of options.extraEntries ?? []) {
    assertSafeRelativeArchivePath(extra.path)
    assert.ok(
      extra.path !== "CORRESPONDING-SOURCE-MANIFEST.json",
      "Reserved manifest path cannot be passed in extraEntries",
    )
    entriesByPath.set(extra.path, extra)
  }

  const orderedContentEntries = Array.from(entriesByPath.values()).toSorted((left, right) =>
    left.path.localeCompare(right.path),
  )
  const manifest: CorrespondingSourceManifest = {
    schema: CORRESPONDING_SOURCE_SCHEMA,
    family: options.family,
    sourceCommit: options.sourceCommit,
    sourceTree: options.sourceTree,
    kernelCommit: options.lock.runtime.kernelCommit,
    runtimeVersion: options.lock.runtime.version,
    runtimeSha256: options.lock.runtime.sha256,
    wafflifyTag: options.lock.wafflify.tag,
    wafflifySha256: options.lock.wafflify.sha256,
    targets,
    spdxEffective: options.spdx.effectiveSpdx,
    spdxPolicy: options.spdx.policy,
    publicArtifacts,
    files: orderedContentEntries.map((entry) => ({
      path: entry.path,
      bytes: entry.bytes.byteLength,
      sha256: sha256Hex(entry.bytes),
    })),
  }
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`
  const manifestBytes = Buffer.from(manifestJson, "utf8")
  const manifestSha256 = sha256Hex(manifestBytes)

  const allEntries = orderedContentEntries
    .concat([{ path: "CORRESPONDING-SOURCE-MANIFEST.json", bytes: manifestBytes, mode: 0o644 }])
    .toSorted((left, right) => left.path.localeCompare(right.path))

  const archiveBytes = createDeterministicTarGz(allEntries)
  const archiveSha256 = sha256Hex(archiveBytes)
  const archiveFilename = `${options.family}-source-${archiveSha256}.tar.gz`
  const normalizedBase = options.assetBase.endsWith("/")
    ? options.assetBase
    : `${options.assetBase}/`

  const receipt: CorrespondingSourceReceipt = {
    schema: CORRESPONDING_SOURCE_SCHEMA,
    family: options.family,
    sourceCommit: options.sourceCommit,
    sourceTree: options.sourceTree,
    kernelCommit: options.lock.runtime.kernelCommit,
    runtimeVersion: options.lock.runtime.version,
    runtimeSha256: options.lock.runtime.sha256,
    wafflifyTag: options.lock.wafflify.tag,
    wafflifySha256: options.lock.wafflify.sha256,
    targets,
    archiveFilename,
    archiveUrl: `${normalizedBase}${archiveFilename}`,
    archiveBytes: archiveBytes.byteLength,
    archiveSha256,
    manifestSha256,
    spdxEffective: options.spdx.effectiveSpdx,
    spdxPolicy: options.spdx.policy,
    publicArtifacts,
    includedPaths: orderedContentEntries.map((entry) => entry.path),
  }
  return { archiveBytes, receipt, manifestJson }
}

function verifyArchiveAgainstReceipt(
  archiveBytes: Uint8Array,
  receipt: CorrespondingSourceReceipt,
  lock: WaffleSdkLock,
): {
  readonly files: ReadonlyMap<string, Buffer>
  readonly manifest: CorrespondingSourceManifest
} {
  assert.equal(
    receipt.schema,
    CORRESPONDING_SOURCE_SCHEMA,
    "Unexpected corresponding-source schema",
  )
  assert.ok(HEX_64.test(receipt.archiveSha256), "Receipt archiveSha256 must be lowercase 64-hex")
  assert.equal(archiveBytes.byteLength, receipt.archiveBytes, "Source archive byte length mismatch")
  assert.equal(sha256Hex(archiveBytes), receipt.archiveSha256, "Source archive sha256 mismatch")
  assert.equal(
    receipt.archiveFilename,
    `${receipt.family}-source-${receipt.archiveSha256}.tar.gz`,
    "Source archive filename does not match content hash",
  )
  assert.equal(receipt.kernelCommit, lock.runtime.kernelCommit, "Receipt kernelCommit !== lock")
  assert.equal(receipt.runtimeVersion, lock.runtime.version, "Receipt runtimeVersion !== lock")
  assert.equal(receipt.runtimeSha256, lock.runtime.sha256, "Receipt runtimeSha256 !== lock")
  assert.equal(receipt.wafflifyTag, lock.wafflify.tag, "Receipt wafflifyTag !== lock")
  assert.equal(receipt.wafflifySha256, lock.wafflify.sha256, "Receipt wafflifySha256 !== lock")

  const parsed = readDeterministicTarGzEntries(archiveBytes, receipt.archiveFilename, false)
  assert.equal(parsed.symlinks.size, 0, "Corresponding source archive must not contain symlinks")
  const manifestBytes = parsed.files.get("CORRESPONDING-SOURCE-MANIFEST.json")
  assert.ok(
    manifestBytes,
    "Corresponding source archive missing CORRESPONDING-SOURCE-MANIFEST.json",
  )
  assert.equal(
    sha256Hex(manifestBytes),
    receipt.manifestSha256,
    "Corresponding source manifest sha256 mismatch",
  )
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as CorrespondingSourceManifest
  assert.equal(manifest.schema, CORRESPONDING_SOURCE_SCHEMA, "Manifest schema mismatch")
  assert.equal(manifest.family, receipt.family, "Manifest family disagrees with receipt")
  assert.equal(manifest.sourceCommit, receipt.sourceCommit, "Manifest sourceCommit mismatch")
  assert.equal(manifest.sourceTree, receipt.sourceTree, "Manifest sourceTree mismatch")
  assert.equal(manifest.kernelCommit, lock.runtime.kernelCommit, "Manifest kernelCommit mismatch")
  assert.equal(manifest.runtimeVersion, lock.runtime.version, "Manifest runtimeVersion mismatch")
  assert.equal(manifest.runtimeSha256, lock.runtime.sha256, "Manifest runtimeSha256 mismatch")
  assert.equal(manifest.wafflifyTag, lock.wafflify.tag, "Manifest wafflifyTag mismatch")
  assert.equal(manifest.wafflifySha256, lock.wafflify.sha256, "Manifest wafflifySha256 mismatch")
  assert.equal(manifest.spdxEffective, receipt.spdxEffective, "Manifest spdxEffective mismatch")
  assert.equal(manifest.spdxPolicy, receipt.spdxPolicy, "Manifest spdxPolicy mismatch")
  assert.deepEqual(manifest.targets, receipt.targets, "Manifest targets mismatch")
  assert.deepEqual(
    manifest.publicArtifacts,
    receipt.publicArtifacts,
    "Manifest publicArtifacts mismatch",
  )
  assert.deepEqual(
    manifest.files.map((entry) => entry.path),
    Array.from(receipt.includedPaths),
    "Manifest included file list disagrees with receipt",
  )

  const expectedArchiveFileCount = manifest.files.length + 1
  assert.equal(
    parsed.files.size,
    expectedArchiveFileCount,
    "Source archive contains undeclared extra files",
  )
  for (const record of manifest.files) {
    const content = parsed.files.get(record.path)
    assert.ok(content, `Source archive missing declared file: ${record.path}`)
    assert.equal(content.byteLength, record.bytes, `File length mismatch for ${record.path}`)
    assert.equal(sha256Hex(content), record.sha256, `File sha256 mismatch for ${record.path}`)
  }
  return { files: parsed.files, manifest }
}

function assertSysrootsMatchTargets(
  targets: readonly WasiTarget[],
  sysrootsByTarget: ReadonlyMap<WasiTarget, string>,
): Map<WasiTarget, string> {
  const verified = new Map<WasiTarget, string>()
  for (const target of targets) {
    const dir = sysrootsByTarget.get(target)
    assert.ok(dir && existsSync(dir), `Offline build missing sysroot for target ${target}`)
    const targetLibDir = join(dir, "lib", target)
    assert.ok(
      existsSync(targetLibDir),
      `Offline build sysroot at "${dir}" does not contain lib/${target} (swapped target?)`,
    )
    verified.set(target, resolve(dir))
  }
  return verified
}

function materializeFilesUnderRoot(root: string, files: ReadonlyMap<string, Buffer>): void {
  const resolvedRoot = resolve(root)
  for (const [relPath, bytes] of files) {
    assertSafeRelativeArchivePath(relPath)
    const targetPath = resolve(resolvedRoot, relPath)
    assert.ok(targetPath.startsWith(resolvedRoot + sep), `Extracted path escapes root: ${relPath}`)
    mkdirSync(dirname(targetPath), { recursive: true })
    writeFileSync(targetPath, bytes)
  }
}

export function prepareExtractedOfflineBuild(
  options: PrepareOfflineBuildOptions,
): HydratedOfflineBuild {
  const { files, manifest } = verifyArchiveAgainstReceipt(
    options.archiveBytes,
    options.receipt,
    options.lock,
  )
  if (options.expectedPaths) {
    const actualPaths = manifest.files.map((entry) => entry.path).toSorted()
    const expectedSorted = Array.from(options.expectedPaths).toSorted()
    assert.deepEqual(
      actualPaths,
      expectedSorted,
      "Offline build archive path set disagrees with expected complete set",
    )
  }

  const runtimeDepPath = `deps/runtime-${options.lock.runtime.version}.tgz`
  const wafflifyDepPath = `deps/${options.lock.wafflify.filename}`
  const runtimeTgz = files.get(runtimeDepPath)
  const wafflifyTgz = files.get(wafflifyDepPath)
  assert.ok(runtimeTgz, `Archive missing locked runtime tarball ${runtimeDepPath}`)
  assert.ok(wafflifyTgz, `Archive missing locked wafflify archive ${wafflifyDepPath}`)
  assert.equal(
    sha256Hex(runtimeTgz),
    options.lock.runtime.sha256,
    "Archived runtime sha256 mismatch",
  )
  assert.equal(
    sha256Hex(wafflifyTgz),
    options.lock.wafflify.sha256,
    "Archived wafflify sha256 mismatch",
  )

  const verifiedSysroots = assertSysrootsMatchTargets(manifest.targets, options.sysrootsByTarget)
  const root = mkdtempSync(join(tmpdir(), `waffle-offline-${manifest.family}-`))
  try {
    materializeFilesUnderRoot(root, files)
    const runtimeDir = join(root, "node_modules", "@waffle-os", "runtime")
    const runtimeFiles = extractNpmTarGzFiles(runtimeTgz)
    const runtimePkgBytes = runtimeFiles.get("package.json")
    assert.ok(runtimePkgBytes, "Archived runtime tarball missing package/package.json")
    const runtimePkg = JSON.parse(runtimePkgBytes.toString("utf8")) as {
      readonly gitHead?: string
      readonly version?: string
      readonly waffleHostInterface?: number
    }
    assert.equal(
      runtimePkg.version,
      options.lock.runtime.version,
      "Archived runtime version mismatch",
    )
    assert.equal(
      runtimePkg.gitHead,
      options.lock.runtime.kernelCommit,
      "Archived runtime gitHead must match kernelCommit, not recipes commit",
    )
    assert.equal(
      runtimePkg.waffleHostInterface,
      options.lock.runtime.waffleHostInterface,
      "Archived runtime waffleHostInterface mismatch",
    )
    materializeFilesUnderRoot(runtimeDir, runtimeFiles)

    const toolingEntry = join(runtimeDir, "tooling", "program", "program-build-tools.ts")
    assert.ok(existsSync(toolingEntry), "Archived runtime missing tooling entrypoint")
    assert.ok(
      relative(runtimeDir, toolingEntry).startsWith("tooling/"),
      "Archived runtime tooling entrypoint escapes runtime directory",
    )

    return {
      root,
      runtimeDir,
      wafflifyArchivePath: join(root, wafflifyDepPath),
      sysroots: verifiedSysroots,
      manifest,
      loadArchivedWafflifyWasm: async () => {
        const mod = (await import(
          pathToFileURL(toolingEntry).href
        )) as typeof import("@waffle-os/runtime/tooling")
        return await mod.loadWafflifyPreparation()
      },
      dispose: () => rmSync(root, { recursive: true, force: true }),
    }
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

export function verifyReconstructedPathSet(
  expectedFiles: ReadonlyMap<string, Uint8Array>,
  reconstructedRoot: string,
  reconstructedPaths: readonly string[],
): void {
  const expectedKeys = Array.from(expectedFiles.keys()).toSorted()
  const actualKeys = Array.from(reconstructedPaths).toSorted()
  assert.deepEqual(
    actualKeys,
    expectedKeys,
    "Reconstructed path set must match the complete expected path set without omissions",
  )
  const resolvedRoot = resolve(reconstructedRoot)
  for (const relPath of expectedKeys) {
    assertSafeRelativeArchivePath(relPath)
    const fullPath = resolve(resolvedRoot, relPath)
    assert.ok(
      fullPath.startsWith(resolvedRoot + sep),
      `Reconstructed file escapes root: ${relPath}`,
    )
    assertNoSymlinkPath(fullPath, resolvedRoot)
    assert.ok(
      lstatSync(fullPath).isFile(),
      `Reconstructed entry must be a regular file: ${relPath}`,
    )
    const actualBytes = readFileSync(fullPath)
    const expectedBytes = Buffer.from(expectedFiles.get(relPath)!)
    assert.equal(
      actualBytes.byteLength,
      expectedBytes.byteLength,
      `Reconstructed size mismatch for ${relPath}`,
    )
    assert.equal(
      sha256Hex(actualBytes),
      sha256Hex(expectedBytes),
      `Reconstructed sha256 mismatch for ${relPath}`,
    )
  }
}

export type ArchivedRuntimeSummary = Pick<VerifiedRuntimeTarball, "archiveBytes" | "lock">
