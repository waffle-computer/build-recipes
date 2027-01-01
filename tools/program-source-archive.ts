import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createDeterministicTarGz,
  hasSysrootOutputs,
  parseWasiLibcPin,
  readDeterministicTarGzEntries,
  wasiSysrootOutputs,
  type TarEntry,
  type WasiLibcPin,
  type WasiTarget,
} from "@waffle-os/runtime/tooling";
import {
  requiresCxxSysroot,
  verifiedSysrootFiles,
  type OfflineSysrootArchives,
} from "./offline/sysroot-archives.ts";
import type { PackageSpdxClosure } from "./program-license-closure.ts";
import { requiredSourceInputsForFamily } from "./staged-cache/program-key.ts";
import { LINKED_LIBRARY, verifyLibraryNotices } from "./notices/library-notices.ts";
import { requiredTargetsForFamily, type KnownFamily } from "./release-schema.ts";
import {
  assertNoSymlinkPath,
  extractNpmTarGzFiles,
  type VerifiedRuntimeTarball,
} from "./runtime-bootstrap.ts";
import { parseWaffleSdkLockJson, type WaffleSdkLock } from "./sdk-lock.ts";

export { requiredTargetsForFamily };

export const CORRESPONDING_SOURCE_SCHEMA = "waffle-corresponding-source/1";

const EXCLUDED_PUBLIC_BASENAMES = new Set([
  "SHA256SUMS",
  "SOURCE-SHA256SUMS",
  "program-release.json",
  "catalog.json",
]);
const SOURCE_ARCHIVE_BASENAME = /^[a-z0-9-]+-source-[0-9a-f]{64}\.tar\.gz$/;
const HEX_40 = /^[0-9a-f]{40}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const MANIFEST_FILENAME = "CORRESPONDING-SOURCE-MANIFEST.json";

export interface PublicArtifactSummary {
  readonly path: string;
  readonly filename: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mediaType: string;
}

export interface ArchivedFileRecord {
  readonly path: string;
  readonly mode: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface CorrespondingSourceReceipt {
  readonly schema: typeof CORRESPONDING_SOURCE_SCHEMA;
  readonly family: KnownFamily;
  readonly sourceCommit: string;
  readonly sourceTree: string;
  readonly kernelCommit: string;
  readonly runtimeVersion: string;
  readonly runtimeSha256: string;
  readonly wafflifyTag: string;
  readonly wafflifySha256: string;
  readonly targets: readonly WasiTarget[];
  readonly archiveFilename: string;
  readonly archiveUrl: string;
  readonly archiveBytes: number;
  readonly archiveSha256: string;
  readonly manifestSha256: string;
  readonly spdxSha256: string;
  readonly spdxEffective: string;
  readonly spdxPolicy: PackageSpdxClosure["policy"];
  readonly publicArtifacts: readonly PublicArtifactSummary[];
  readonly includedPaths: readonly string[];
}

export interface CorrespondingSourceManifest {
  readonly schema: typeof CORRESPONDING_SOURCE_SCHEMA;
  readonly family: KnownFamily;
  readonly sourceCommit: string;
  readonly sourceTree: string;
  readonly kernelCommit: string;
  readonly runtimeVersion: string;
  readonly runtimeSha256: string;
  readonly wafflifyTag: string;
  readonly wafflifySha256: string;
  readonly targets: readonly WasiTarget[];
  readonly spdxSha256: string;
  readonly spdx: PackageSpdxClosure;
  readonly publicArtifacts: readonly PublicArtifactSummary[];
  readonly files: readonly ArchivedFileRecord[];
}

export interface BuildSourceArchiveOptions {
  readonly repoRoot: string;
  readonly family: KnownFamily;
  readonly assetBase: string;
  readonly sourceCommit: string;
  readonly sourceTree: string;
  readonly lock: WaffleSdkLock;
  readonly runtimeTarballBytes: Uint8Array;
  readonly wafflifyArchiveBytes: Uint8Array;
  /** The source of the C library every program links, as the runtime pins it. */
  readonly libcSourceArchiveBytes: Uint8Array;
  readonly spdx: PackageSpdxClosure;
  readonly publicArtifacts: readonly PublicArtifactSummary[];
  readonly trackedPaths: readonly string[];
  readonly extraEntries?: readonly TarEntry[];
}

export interface BuiltSourceArchive {
  readonly archiveBytes: Buffer;
  readonly receipt: CorrespondingSourceReceipt;
  readonly manifestJson: string;
}

export interface HydratedOfflineBuild {
  readonly root: string;
  readonly runtimeDir: string;
  readonly wafflifyArchivePath: string;
  readonly libcPin: WasiLibcPin;
  readonly sysroots: ReadonlyMap<WasiTarget, string>;
  readonly manifest: CorrespondingSourceManifest;
  readonly loadArchivedWafflifyWasm: () => Promise<
    Awaited<ReturnType<typeof import("@waffle-os/runtime/tooling").loadWafflifyPreparation>>
  >;
  readonly dispose: () => void;
}

export interface PrepareOfflineBuildOptions extends OfflineSysrootArchives {
  readonly archiveBytes: Uint8Array;
  readonly receipt: CorrespondingSourceReceipt;
  readonly lock: WaffleSdkLock;
  readonly expectedPaths?: readonly string[];
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertSafeRelativeArchivePath(relPath: string): void {
  assert.ok(
    relPath.length > 0 &&
      !isAbsolute(relPath) &&
      !relPath.includes("\\") &&
      !relPath.includes("\0"),
    `Unsafe archive path: "${relPath}"`,
  );
  for (const segment of relPath.split("/")) {
    assert.ok(
      segment.length > 0 && segment !== "." && segment !== "..",
      `Unsafe archive path segment in "${relPath}"`,
    );
  }
}

function assertPublicArtifactsAndSpdxMatch(
  artifacts: readonly PublicArtifactSummary[],
  spdx: PackageSpdxClosure,
): PublicArtifactSummary[] {
  const seen = new Set<string>();
  const normalized: PublicArtifactSummary[] = [];
  for (const artifact of artifacts) {
    assert.ok(
      !EXCLUDED_PUBLIC_BASENAMES.has(artifact.filename),
      `Corresponding source manifest must exclude ${artifact.filename}`,
    );
    assert.ok(
      !SOURCE_ARCHIVE_BASENAME.test(artifact.filename),
      `Corresponding source manifest must exclude source archive ${artifact.filename}`,
    );
    assert.ok(!seen.has(artifact.path), `Duplicate public artifact path: ${artifact.path}`);
    seen.add(artifact.path);
    normalized.push(artifact);
  }
  const ordered = normalized.toSorted((left, right) => left.path.localeCompare(right.path));
  const expectedBinding = ordered.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }));
  const spdxBinding = spdx.artifacts
    .toSorted((left, right) => left.path.localeCompare(right.path))
    .map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }));
  assert.deepEqual(
    spdxBinding,
    expectedBinding,
    "SPDX closure artifact bindings do not match public artifact inventory",
  );
  return ordered;
}

type GitTreeBlob = {
  readonly path: string;
  readonly mode: number;
  readonly oid: string;
};

function parseGitLsTreeZ(output: string): GitTreeBlob[] {
  const records: GitTreeBlob[] = [];
  for (const line of output.split("\0")) {
    if (line.length === 0) continue;
    const tabIndex = line.indexOf("\t");
    assert.ok(tabIndex > 0, `Malformed git ls-tree record: ${line}`);
    const header = line.slice(0, tabIndex).split(" ");
    const modeOctal = header[0];
    const objectType = header[1];
    const oid = header[2];
    const filePath = line.slice(tabIndex + 1);
    assert.equal(
      objectType,
      "blob",
      `Expected git blob for ${filePath}, got ${String(objectType)}`,
    );
    assert.ok(
      modeOctal === "100644" || modeOctal === "100755",
      `Unsupported git blob mode ${String(modeOctal)} for ${filePath}`,
    );
    assert.ok(oid && HEX_40.test(oid), `Invalid git blob sha for ${filePath}`);
    records.push({
      path: filePath,
      mode: modeOctal === "100755" ? 0o755 : 0o644,
      oid,
    });
  }
  return records.toSorted((left, right) => left.path.localeCompare(right.path));
}

export function readCommitBlobs(
  repoRoot: string,
  commit: string,
  paths: readonly string[] = [],
): GitTreeBlob[] {
  const list = execFileSync("git", ["ls-tree", "-r", "-z", commit, "--"].concat(paths), {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return parseGitLsTreeZ(list);
}

export function gitBlobSha1(bytes: Uint8Array): string {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

function isSameAsBlob(path: string, blob: GitTreeBlob): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  // Git goes by the owner's bit alone.
  const mode = (stat.mode & constants.S_IXUSR) === 0 ? 0o644 : 0o755;
  return mode === blob.mode && gitBlobSha1(readFileSync(path)) === blob.oid;
}

/**
 * The files of a checkout at `paths` that aren't as the archive of `commit` has them, with those it lacks.
 * It reads them all, because `git status` leaves out edits of files that the index marks as unchanged.
 */
export function filesUnlikeCommit(
  repoRoot: string,
  commit: string,
  paths: readonly string[],
): string[] {
  const blobs = readCommitBlobs(repoRoot, commit, paths);
  const committed = new Set(blobs.map((blob) => blob.path));
  const present = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--"].concat(paths),
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const added = present.split("\0").filter((path) => path.length > 0 && !committed.has(path));
  return blobs
    .filter((blob) => !isSameAsBlob(resolve(repoRoot, blob.path), blob))
    .map((blob) => blob.path)
    .concat(added);
}

function assertRequiredTreeIncluded(
  allTaggedBlobs: readonly GitTreeBlob[],
  includedPaths: ReadonlySet<string>,
  family: KnownFamily,
  treeDir: string,
  sourceCommit: string,
): void {
  const prefix = `${treeDir}/`;
  const treeBlobs = allTaggedBlobs.filter((entry) => entry.path.startsWith(prefix));
  assert.ok(treeBlobs.length > 0, `Commit ${sourceCommit} has no tracked tree under ${prefix}`);
  for (const required of treeBlobs) {
    assert.ok(
      includedPaths.has(required.path),
      `Corresponding source archive for ${family} omits tracked file: ${required.path}`,
    );
  }
}

function assertRequiredTaggedPathsIncluded(
  allTaggedBlobs: readonly GitTreeBlob[],
  includedPaths: ReadonlySet<string>,
  family: KnownFamily,
  sourceCommit: string,
): void {
  const { requiredFiles, requiredTrees, requiredTrackedPrefixes } =
    requiredSourceInputsForFamily(family);
  const taggedPathSet = new Set(allTaggedBlobs.map((entry) => entry.path));
  for (const requiredFile of requiredFiles) {
    assert.ok(
      taggedPathSet.has(requiredFile),
      `Tagged commit ${sourceCommit} is missing required shared input "${requiredFile}"`,
    );
    assert.ok(
      includedPaths.has(requiredFile),
      `Corresponding source archive for ${family} omits required shared input: ${requiredFile}`,
    );
  }

  for (const treeDir of requiredTrees) {
    assertRequiredTreeIncluded(allTaggedBlobs, includedPaths, family, treeDir, sourceCommit);
  }

  for (const prefix of requiredTrackedPrefixes) {
    for (const entry of allTaggedBlobs) {
      if (!entry.path.startsWith(prefix)) continue;
      assert.ok(
        includedPaths.has(entry.path),
        `Corresponding source archive for ${family} omits tracked shared input: ${entry.path}`,
      );
    }
  }
}

function readVerifiedGitTreeBlobs(
  repoRoot: string,
  sourceCommit: string,
  expectedTree: string,
  family: KnownFamily,
  trackedPaths: readonly string[],
  lock: WaffleSdkLock,
): { readonly blobs: readonly GitTreeBlob[]; readonly allTaggedPaths: ReadonlySet<string> } {
  const actualTree = execFileSync("git", ["rev-parse", "--verify", `${sourceCommit}^{tree}`], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  assert.equal(
    actualTree,
    expectedTree,
    `Tagged commit ${sourceCommit} tree ${actualTree} !== declared sourceTree ${expectedTree}`,
  );

  const allTaggedBlobs = readCommitBlobs(repoRoot, sourceCommit);
  const allTaggedByPath = new Map(allTaggedBlobs.map((entry) => [entry.path, entry]));

  const pathsToRead = Array.from(new Set(trackedPaths));
  assert.ok(pathsToRead.length > 0, "Tracked path list for source archive must be non-empty");
  const blobs = readCommitBlobs(repoRoot, sourceCommit, pathsToRead);
  assert.ok(blobs.length > 0, `No tracked files resolved in commit ${sourceCommit}`);

  const includedPaths = new Set(blobs.map((entry) => entry.path));
  assertRequiredTaggedPathsIncluded(allTaggedBlobs, includedPaths, family, sourceCommit);

  const lockBlob = allTaggedByPath.get("waffle-sdk.lock.json");
  assert.ok(lockBlob, `Tagged commit ${sourceCommit} is missing waffle-sdk.lock.json`);
  const taggedLockText = execFileSync("git", ["cat-file", "blob", lockBlob.oid], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  const taggedLock = parseWaffleSdkLockJson(taggedLockText);
  assert.deepEqual(
    taggedLock,
    lock,
    `Tagged commit ${sourceCommit} waffle-sdk.lock.json disagrees with supplied SDK lock`,
  );

  return { blobs, allTaggedPaths: new Set(allTaggedByPath.keys()) };
}

function libcPinOfRuntime(runtimeFiles: ReadonlyMap<string, Buffer>): WasiLibcPin {
  const bytes = runtimeFiles.get("scripts/wasi-libc.json");
  assert.ok(bytes, "Archived runtime tarball missing scripts/wasi-libc.json");
  return parseWasiLibcPin(bytes);
}

function assertPinnedLibcSource(pin: WasiLibcPin, bytes: Uint8Array): void {
  assert.equal(
    sha256Hex(bytes),
    pin.sourceSha256,
    `wasi-libc source archive sha256 disagrees with archived SDK pin ${pin.sourceAsset}`,
  );
}

/** Where a source archive keeps what it pins itself: the SDK and the source of the C library. */
function dependencyPath(filename: string): string {
  return `deps/${filename}`;
}

export function buildCorrespondingSourceArchive(
  options: BuildSourceArchiveOptions,
): BuiltSourceArchive {
  assert.ok(HEX_40.test(options.sourceCommit), "sourceCommit must be a 40-char lowercase git sha");
  assert.ok(HEX_40.test(options.sourceTree), "sourceTree must be a 40-char lowercase git tree sha");
  assert.equal(
    options.runtimeTarballBytes.byteLength,
    options.lock.runtime.bytes,
    "runtimeTarballBytes length disagrees with lock",
  );
  assert.equal(
    sha256Hex(options.runtimeTarballBytes),
    options.lock.runtime.sha256,
    "runtimeTarballBytes sha256 disagrees with lock",
  );
  assert.equal(
    options.wafflifyArchiveBytes.byteLength,
    options.lock.wafflify.bytes,
    "wafflifyArchiveBytes length disagrees with lock",
  );
  assert.equal(
    sha256Hex(options.wafflifyArchiveBytes),
    options.lock.wafflify.sha256,
    "wafflifyArchiveBytes sha256 disagrees with lock",
  );

  const targets = requiredTargetsForFamily(options.family);
  const publicArtifacts = assertPublicArtifactsAndSpdxMatch(options.publicArtifacts, options.spdx);
  const { blobs, allTaggedPaths } = readVerifiedGitTreeBlobs(
    options.repoRoot,
    options.sourceCommit,
    options.sourceTree,
    options.family,
    options.trackedPaths,
    options.lock,
  );

  const entriesByPath = new Map<string, TarEntry>();
  for (const blob of blobs) {
    assertSafeRelativeArchivePath(blob.path);
    const content = execFileSync("git", ["cat-file", "blob", blob.oid], {
      cwd: options.repoRoot,
      maxBuffer: 64 * 1024 * 1024,
    });
    entriesByPath.set(blob.path, { path: blob.path, bytes: content, mode: blob.mode });
  }

  const libcPin = libcPinOfRuntime(extractNpmTarGzFiles(Buffer.from(options.runtimeTarballBytes)));
  assertPinnedLibcSource(libcPin, options.libcSourceArchiveBytes);
  const dependencies = [
    [`runtime-${options.lock.runtime.version}.tgz`, options.runtimeTarballBytes],
    [options.lock.wafflify.filename, options.wafflifyArchiveBytes],
    [libcPin.sourceAsset, options.libcSourceArchiveBytes],
  ] as const;
  for (const [filename, bytes] of dependencies) {
    const path = dependencyPath(filename);
    assert.ok(!allTaggedPaths.has(path), `Tracked file collides with ${path}`);
    entriesByPath.set(path, { path, bytes: Buffer.from(bytes), mode: 0o644 });
  }

  for (const extra of options.extraEntries ?? []) {
    assertSafeRelativeArchivePath(extra.path);
    assert.ok(extra.path !== MANIFEST_FILENAME, "Reserved manifest path cannot be in extraEntries");
    assert.ok(
      !allTaggedPaths.has(extra.path) && !entriesByPath.has(extra.path),
      `extraEntries path "${extra.path}" collides with a tracked or dependency entry`,
    );
    entriesByPath.set(extra.path, extra);
  }

  const orderedContentEntries = Array.from(entriesByPath.values());
  orderedContentEntries.sort((left, right) => left.path.localeCompare(right.path));
  const spdxSha256 = sha256Hex(JSON.stringify(options.spdx));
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
    spdxSha256,
    spdx: options.spdx,
    publicArtifacts,
    files: orderedContentEntries.map((entry) => ({
      path: entry.path,
      mode: entry.mode ?? 0o644,
      bytes: entry.bytes.byteLength,
      sha256: sha256Hex(entry.bytes),
    })),
  };
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestBytes = Buffer.from(manifestJson, "utf8");
  const manifestSha256 = sha256Hex(manifestBytes);

  const allEntries = orderedContentEntries
    .concat([{ path: MANIFEST_FILENAME, bytes: manifestBytes, mode: 0o644 }])
    .toSorted((left, right) => left.path.localeCompare(right.path));

  const archiveBytes = createDeterministicTarGz(allEntries);
  const archiveSha256 = sha256Hex(archiveBytes);
  const archiveFilename = `${options.family}-source-${archiveSha256}.tar.gz`;
  const normalizedBase = options.assetBase.endsWith("/")
    ? options.assetBase
    : `${options.assetBase}/`;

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
    spdxSha256,
    spdxEffective: options.spdx.effectiveSpdx,
    spdxPolicy: options.spdx.policy,
    publicArtifacts,
    includedPaths: orderedContentEntries.map((entry) => entry.path),
  };
  return { archiveBytes, receipt, manifestJson };
}

function verifyLockedArchiveDependencies(
  files: ReadonlyMap<string, Buffer>,
  lock: WaffleSdkLock,
): {
  readonly runtimeTgz: Buffer;
  readonly wafflifyTgz: Buffer;
  readonly runtimeFiles: Map<string, Buffer>;
  readonly libcPin: WasiLibcPin;
  readonly libcSource: Buffer;
} {
  const runtimeDepPath = dependencyPath(`runtime-${lock.runtime.version}.tgz`);
  const wafflifyDepPath = dependencyPath(lock.wafflify.filename);
  const runtimeTgz = files.get(runtimeDepPath);
  const wafflifyTgz = files.get(wafflifyDepPath);
  assert.ok(runtimeTgz, `Archive missing locked runtime tarball ${runtimeDepPath}`);
  assert.ok(wafflifyTgz, `Archive missing locked wafflify archive ${wafflifyDepPath}`);
  assert.equal(runtimeTgz.byteLength, lock.runtime.bytes, "Archived runtime byte length mismatch");
  assert.equal(sha256Hex(runtimeTgz), lock.runtime.sha256, "Archived runtime sha256 mismatch");
  assert.equal(
    wafflifyTgz.byteLength,
    lock.wafflify.bytes,
    "Archived wafflify byte length mismatch",
  );
  assert.equal(sha256Hex(wafflifyTgz), lock.wafflify.sha256, "Archived wafflify sha256 mismatch");

  const runtimeFiles = extractNpmTarGzFiles(runtimeTgz);
  const runtimePkgBytes = runtimeFiles.get("package.json");
  assert.ok(runtimePkgBytes, "Archived runtime tarball missing package/package.json");
  const runtimePkg = JSON.parse(runtimePkgBytes.toString("utf8")) as {
    readonly gitHead?: string;
    readonly version?: string;
    readonly waffleHostInterface?: number;
  };
  assert.equal(runtimePkg.version, lock.runtime.version, "Archived runtime version mismatch");
  assert.equal(
    runtimePkg.gitHead,
    lock.runtime.kernelCommit,
    "Archived runtime gitHead must match kernelCommit, not recipes commit",
  );
  assert.equal(
    runtimePkg.waffleHostInterface,
    lock.runtime.waffleHostInterface,
    "Archived runtime waffleHostInterface mismatch",
  );
  const libcPin = libcPinOfRuntime(runtimeFiles);
  const libcSource = files.get(dependencyPath(libcPin.sourceAsset));
  assert.ok(libcSource, `Archive missing the wasi-libc source ${libcPin.sourceAsset}`);
  assertPinnedLibcSource(libcPin, libcSource);
  return { runtimeTgz, wafflifyTgz, runtimeFiles, libcPin, libcSource };
}

export function verifyArchiveAgainstReceipt(
  archiveBytes: Uint8Array,
  receipt: CorrespondingSourceReceipt,
  lock: WaffleSdkLock,
): {
  readonly files: ReadonlyMap<string, Buffer>;
  readonly manifest: CorrespondingSourceManifest;
  readonly runtimeFiles: Map<string, Buffer>;
  readonly wafflifyTgz: Buffer;
  readonly libcPin: WasiLibcPin;
  readonly libcSource: Buffer;
} {
  assert.equal(
    receipt.schema,
    CORRESPONDING_SOURCE_SCHEMA,
    "Unexpected corresponding-source schema",
  );
  assert.ok(HEX_64.test(receipt.archiveSha256), "Receipt archiveSha256 must be lowercase 64-hex");
  assert.equal(
    archiveBytes.byteLength,
    receipt.archiveBytes,
    "Source archive byte length mismatch",
  );
  assert.equal(sha256Hex(archiveBytes), receipt.archiveSha256, "Source archive sha256 mismatch");
  assert.equal(
    receipt.archiveFilename,
    `${receipt.family}-source-${receipt.archiveSha256}.tar.gz`,
    "Source archive filename does not match content hash",
  );
  const expectedTargets = requiredTargetsForFamily(receipt.family);
  assert.deepEqual(
    Array.from(receipt.targets),
    Array.from(expectedTargets),
    `Receipt targets for ${receipt.family} disagree with canonical required targets`,
  );
  assert.equal(receipt.kernelCommit, lock.runtime.kernelCommit, "Receipt kernelCommit !== lock");
  assert.equal(receipt.runtimeVersion, lock.runtime.version, "Receipt runtimeVersion !== lock");
  assert.equal(receipt.runtimeSha256, lock.runtime.sha256, "Receipt runtimeSha256 !== lock");
  assert.equal(receipt.wafflifyTag, lock.wafflify.tag, "Receipt wafflifyTag !== lock");
  assert.equal(receipt.wafflifySha256, lock.wafflify.sha256, "Receipt wafflifySha256 !== lock");

  const parsed = readDeterministicTarGzEntries(archiveBytes, receipt.archiveFilename, false);
  assert.equal(parsed.symlinks.size, 0, "Corresponding source archive must not contain symlinks");
  const manifestBytes = parsed.files.get(MANIFEST_FILENAME);
  assert.ok(manifestBytes, `Corresponding source archive missing ${MANIFEST_FILENAME}`);
  assert.equal(
    sha256Hex(manifestBytes),
    receipt.manifestSha256,
    "Corresponding source manifest sha256 mismatch",
  );
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as CorrespondingSourceManifest;
  assert.equal(manifest.schema, CORRESPONDING_SOURCE_SCHEMA, "Manifest schema mismatch");
  assert.equal(manifest.family, receipt.family, "Manifest family disagrees with receipt");
  assert.equal(manifest.sourceCommit, receipt.sourceCommit, "Manifest sourceCommit mismatch");
  assert.equal(manifest.sourceTree, receipt.sourceTree, "Manifest sourceTree mismatch");
  assert.equal(manifest.kernelCommit, lock.runtime.kernelCommit, "Manifest kernelCommit mismatch");
  assert.equal(manifest.runtimeVersion, lock.runtime.version, "Manifest runtimeVersion mismatch");
  assert.equal(manifest.runtimeSha256, lock.runtime.sha256, "Manifest runtimeSha256 mismatch");
  assert.equal(manifest.wafflifyTag, lock.wafflify.tag, "Manifest wafflifyTag mismatch");
  assert.equal(manifest.wafflifySha256, lock.wafflify.sha256, "Manifest wafflifySha256 mismatch");
  assert.deepEqual(
    Array.from(manifest.targets),
    Array.from(expectedTargets),
    "Manifest targets disagree with canonical required targets",
  );
  assert.equal(manifest.spdxSha256, receipt.spdxSha256, "Manifest spdxSha256 mismatch");
  assert.equal(
    sha256Hex(JSON.stringify(manifest.spdx)),
    manifest.spdxSha256,
    "Manifest embedded SPDX closure digest mismatch",
  );
  assert.equal(
    manifest.spdx.effectiveSpdx,
    receipt.spdxEffective,
    "Manifest spdxEffective mismatch",
  );
  assert.equal(manifest.spdx.policy, receipt.spdxPolicy, "Manifest spdxPolicy mismatch");
  assertPublicArtifactsAndSpdxMatch(manifest.publicArtifacts, manifest.spdx);
  assert.deepEqual(
    manifest.publicArtifacts,
    receipt.publicArtifacts,
    "Manifest artifacts mismatch",
  );
  assert.deepEqual(
    manifest.files.map((entry) => entry.path),
    Array.from(receipt.includedPaths),
    "Manifest included file list disagrees with receipt",
  );

  assert.equal(
    parsed.files.size,
    manifest.files.length + 1,
    "Source archive contains undeclared extra files",
  );
  for (const record of manifest.files) {
    const content = parsed.files.get(record.path);
    assert.ok(content, `Source archive missing declared file: ${record.path}`);
    assert.equal(content.byteLength, record.bytes, `File length mismatch for ${record.path}`);
    assert.equal(sha256Hex(content), record.sha256, `File sha256 mismatch for ${record.path}`);
  }
  const dependencies = verifyLockedArchiveDependencies(parsed.files, lock);
  return { files: parsed.files, manifest, ...dependencies };
}

function verifyNoticesInLibcSource(libcSourceBytes: Uint8Array): void {
  const root = mkdtempSync(join(tmpdir(), "waffle-libc-notices-"));
  try {
    execFileSync("tar", ["-xzf", "-", "--strip-components=1", "-C", root], {
      input: libcSourceBytes,
    });
    verifyLibraryNotices(LINKED_LIBRARY.WASI_LIBC, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function materializeFilesUnderRoot(
  root: string,
  files: ReadonlyMap<string, Buffer>,
  modesByPath?: ReadonlyMap<string, number>,
): void {
  const resolvedRoot = resolve(root);
  for (const [relPath, bytes] of files) {
    assertSafeRelativeArchivePath(relPath);
    const targetPath = resolve(resolvedRoot, relPath);
    assert.ok(targetPath.startsWith(resolvedRoot + sep), `Extracted path escapes root: ${relPath}`);
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, bytes);
    const mode = modesByPath?.get(relPath);
    if (mode !== undefined) chmodSync(targetPath, mode);
  }
}

function hydrateVerifiedSysroots(
  offlineRoot: string,
  family: KnownFamily,
  pin: WasiLibcPin,
  archives: OfflineSysrootArchives,
): Map<WasiTarget, string> {
  const hydrated = new Map<WasiTarget, string>();
  for (const target of requiredTargetsForFamily(family)) {
    const strippedFiles = verifiedSysrootFiles(family, target, pin, archives);
    const sysrootDir = join(offlineRoot, ".sysroots", target);
    materializeFilesUnderRoot(sysrootDir, strippedFiles);
    for (const relOutput of wasiSysrootOutputs(target)) {
      const outputPath = resolve(sysrootDir, relOutput);
      assert.ok(
        existsSync(outputPath) && lstatSync(outputPath).isFile(),
        `Hydrated sysroot for ${target} is missing required output "${relOutput}"`,
      );
      assert.ok(
        readFileSync(outputPath).byteLength > 0,
        `Hydrated sysroot for ${target} has empty required output "${relOutput}"`,
      );
    }
    if (requiresCxxSysroot(family)) {
      assert.ok(
        hasSysrootOutputs(sysrootDir, target, true),
        `Incomplete C++ sysroot for ${target}`,
      );
    }
    hydrated.set(target, sysrootDir);
  }
  return hydrated;
}

export function prepareExtractedOfflineBuild(
  options: PrepareOfflineBuildOptions,
): HydratedOfflineBuild {
  const { files, manifest, runtimeFiles, libcPin, libcSource } = verifyArchiveAgainstReceipt(
    options.archiveBytes,
    options.receipt,
    options.lock,
  );
  if (options.expectedPaths) {
    const actualPaths = manifest.files.map((entry) => entry.path).toSorted();
    const expectedSorted = Array.from(options.expectedPaths);
    expectedSorted.sort();
    assert.deepEqual(
      actualPaths,
      expectedSorted,
      "Offline build archive path set disagrees with expected complete set",
    );
  }

  verifyNoticesInLibcSource(libcSource);

  const root = mkdtempSync(join(tmpdir(), `waffle-offline-${manifest.family}-`));
  try {
    const modesByPath = new Map<string, number>(
      manifest.files.map((record) => [record.path, record.mode]),
    );
    materializeFilesUnderRoot(root, files, modesByPath);
    const runtimeDir = join(root, "node_modules", "@waffle-os", "runtime");
    materializeFilesUnderRoot(runtimeDir, runtimeFiles);
    const hydratedSysroots = hydrateVerifiedSysroots(root, manifest.family, libcPin, options);

    const toolingEntry = join(runtimeDir, "tooling", "program", "program-build-tools.ts");
    assert.ok(existsSync(toolingEntry), "Archived runtime missing tooling entrypoint");
    assert.ok(
      relative(runtimeDir, toolingEntry).startsWith("tooling/"),
      "Archived runtime tooling entrypoint escapes runtime directory",
    );

    return {
      root,
      runtimeDir,
      wafflifyArchivePath: join(root, dependencyPath(options.lock.wafflify.filename)),
      libcPin,
      sysroots: hydratedSysroots,
      manifest,
      loadArchivedWafflifyWasm: async () => {
        const mod = (await import(
          pathToFileURL(toolingEntry).href
        )) as typeof import("@waffle-os/runtime/tooling");
        return await mod.loadWafflifyPreparation();
      },
      dispose: () => rmSync(root, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function collectDiskFiles(currentDir: string, prefix: string, out: string[]): void {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = join(currentDir, entry.name);
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    assert.ok(!entry.isSymbolicLink(), `Reconstructed output contains symlink: ${relPath}`);
    if (entry.isDirectory()) {
      collectDiskFiles(fullPath, relPath, out);
      continue;
    }
    assert.ok(entry.isFile(), `Reconstructed output contains non-regular entry: ${relPath}`);
    out.push(relPath);
  }
}

export function verifyReconstructedPathSet(
  expectedFiles: ReadonlyMap<string, Uint8Array>,
  reconstructedRoot: string,
): void {
  const resolvedRoot = resolve(reconstructedRoot);
  assertNoSymlinkPath(resolvedRoot);
  const actualPaths: string[] = [];
  collectDiskFiles(resolvedRoot, "", actualPaths);
  const actualKeys = actualPaths.toSorted();
  const expectedKeys = Array.from(expectedFiles.keys());
  expectedKeys.sort();
  assert.deepEqual(
    actualKeys,
    expectedKeys,
    "Reconstructed output directory files must match the complete expected inventory without omissions or extras",
  );
  for (const relPath of expectedKeys) {
    assertSafeRelativeArchivePath(relPath);
    const fullPath = resolve(resolvedRoot, relPath);
    assert.ok(
      fullPath.startsWith(resolvedRoot + sep),
      `Reconstructed file escapes root: ${relPath}`,
    );
    assertNoSymlinkPath(fullPath, resolvedRoot);
    const actualBytes = readFileSync(fullPath);
    const expectedBytes = Buffer.from(expectedFiles.get(relPath)!);
    assert.equal(
      actualBytes.byteLength,
      expectedBytes.byteLength,
      `Reconstructed size mismatch for ${relPath}`,
    );
    assert.equal(
      sha256Hex(actualBytes),
      sha256Hex(expectedBytes),
      `Reconstructed sha256 mismatch for ${relPath}`,
    );
  }
}

export type ArchivedRuntimeSummary = Pick<VerifiedRuntimeTarball, "archiveBytes" | "lock">;
