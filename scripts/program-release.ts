/**
 * Stage 4 (`assemble`) deterministic release assembler for `waffle-program-release/6`.
 *
 * Strictly unprivileged and data-only: never executes compilers, family scripts, guest Wasm,
 * or offline rebuilds, and never reads publishing credentials. Verifies every family bundle,
 * all three browser qualification receipts (Chromium, Firefox, WebKit) against each family's
 * qualification policy, the pair qualification receipt (when coreutils or findutils is selected),
 * committed hardware receipts for each required profile, every corresponding-source archive as data
 * against the tagged Git tree, global SPDX/license closure, and cross-family uniqueness before
 * emitting deterministic `SHA256SUMS`, `SOURCE-SHA256SUMS`, and byte-identical
 * `program-release.json` + `catalog.json`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { acceptanceCasesForFamilies } from "../tools/family-acceptance.ts";
import { verifyFamilyBundleDirectory, type VerifiedFamilyBundle } from "../tools/family-bundle.ts";
import {
  assertBrowserHelperFetches,
  admittedLicenseFilenamesForFamily,
  QUALIFICATION_MODE,
} from "../tools/family-spec.ts";
import {
  assertLowerHex40,
  assertLowerHex64,
  assertNonEmptyString,
  assertPositiveSafeInt,
  parseStrictJson,
} from "../tools/json-strict.ts";
import { assertNoticesNameSource } from "../tools/notices/public-notices.ts";
import {
  pinnedUpstreamArchivesForReleaseFamily,
  upstreamArchiveEntryPath,
} from "../tools/offline/upstream-archives.ts";
import type { PackageSpdxClosure } from "../tools/program-license-closure.ts";
import {
  LICENSE_CATEGORY,
  LICENSE_POLICY as SPDX_POLICY,
  assertCategoryPermitted,
  assertGpl2OnlyCompatible,
  combineEffectiveSpdx,
  evaluateSpdxExpression,
  type LicenseCategory,
} from "../tools/program-spdx.ts";
import {
  type CorrespondingSourceReceipt,
  gitBlobSha1,
  verifyArchiveAgainstReceipt,
} from "../tools/program-source-archive.ts";
import { requiredSourceInputsForFamily } from "../tools/staged-cache/program-key.ts";
import {
  BASE_FAMILIES,
  BROWSER_ENGINES,
  CANONICAL_FAMILIES,
  COPYLEFT_OPT_IN_FAMILIES,
  expectedAssetBase,
  FAMILY,
  FAMILY_PAYLOAD_REQUIRES,
  LICENSE_POLICY,
  MEDIA_TYPES,
  RELEASE_OPERATIONS,
  RELEASE_PROGRAMS,
  RELEASE_SCHEMA_VERSION,
  SOURCE_RECEIPT_SCHEMA,
  TAG_STATES,
  validateBaseLicensePolicy,
  validateReleaseCatalog,
  type BrowserEngine,
  type FamilyLicenseClassification,
  type KnownFamily,
  type ProgramReleaseCatalog,
  type ReleaseArtifact,
  type ReleaseFamily,
  type ReleaseMediaType,
  type ReleaseProgram,
} from "../tools/release-schema.ts";
import { assertNoSymlinkPath, readCommittedSdkLock } from "../tools/runtime-bootstrap.ts";
import { SDK_LOCK_CONSTANTS, type WaffleSdkLock } from "../tools/sdk-lock.ts";
import {
  BROWSER_RECEIPT_SCHEMA,
  verifyConsumerQualificationEntries,
} from "./browser-qualification-receipt.ts";
import { PAIR_PEERS } from "./ci-plan.ts";
import {
  HARDWARE_RECEIPT_ROOT,
  isGitAncestor,
  reportKnownLimitations,
  verifyHardwareQualification,
  type HardwareReceiptFile,
  type KnownLimitationReport,
} from "./hardware-qualification-receipt.ts";
import {
  QUALIFICATION_POLICY_BY_FAMILY,
  type HardwareRequirement,
} from "./qualification-policy.ts";
import {
  RELEASE_DOWNLOAD_RECEIPT_SCHEMA,
  type DownloadedFamilyArtifactRecord,
  type ReleaseAssembleDownloadReceipt,
} from "./download-release-artifacts.ts";
import { PAIR_QUALIFICATION_SCHEMA, type PairQualificationReceipt } from "./pair-qualify.ts";
import { computeReleaseSums, releaseFiles } from "./program-registry.ts";
import {
  parseReleaseFamiliesSelection,
  parseReleaseTagVersion,
  verifyCleanAnnotatedTagCheckout,
} from "./program-release-preflight.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

export type ReleaseOperation = (typeof RELEASE_OPERATIONS)[keyof typeof RELEASE_OPERATIONS];

export interface AssembleReleaseOptions {
  readonly repoRoot?: string;
  readonly tag: string;
  readonly familiesRaw: string;
  readonly operation: ReleaseOperation;
  readonly bundlesDir: string;
  readonly browsersDir: string;
  readonly pairReceiptPath?: string;
  readonly downloadReceiptPath?: string;
  readonly outDir: string;
  readonly githubOutputPath?: string;
  readonly expectedRunId?: string;
  readonly expectedRunAttempt?: string;
  readonly expectedSourceCommit?: string;
  readonly expectedSdkLockSha256?: string;
  readonly expectedReleaseTag?: string;
  readonly skipTagCheckoutCheck?: boolean;
  readonly sourceCommitOverride?: string;
  readonly mainRef?: string;
  readonly resolveUpstreamArchives?: typeof pinnedUpstreamArchivesForReleaseFamily;
  readonly hardwareRequirement?: (family: KnownFamily) => HardwareRequirement;
}

export interface AssembledReleaseResult {
  readonly schema: "waffle-release-assembly/1";
  readonly tag: string;
  readonly version: string;
  readonly operation: ReleaseOperation;
  readonly sourceCommit: string;
  readonly kernelCommit: string;
  readonly sdkLockSha256: string;
  readonly assetsDir: string;
  readonly catalogSha256: string;
  readonly catalogBytes: number;
  readonly families: readonly KnownFamily[];
  readonly payloadCount: number;
  readonly sourceArchiveCount: number;
  /** Hardware tests skipped or failing for a known limitation. They did not pass. */
  readonly knownLimitations: readonly KnownLimitationReport[];
}

interface VerifiedBrowserReceipt {
  readonly engine: BrowserEngine;
  readonly version: string;
  readonly sdkLockSha256: string;
  readonly families: readonly {
    readonly family: KnownFamily;
    readonly manifestSha256: string;
    readonly runId: string;
    readonly runAttempt: string;
    readonly artifactId?: number;
    readonly artifactZipDigest?: string;
  }[];
  readonly completedCases: readonly string[];
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function runGit(repoRoot: string, args: readonly string[]): string {
  return execFileSync("git", Array.from(args), {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  }).trim();
}

function parseDownloadReceipt(
  receiptPath: string,
  expectedFamilies: readonly KnownFamily[],
  sourceCommit: string,
  expectedRunId?: string,
  expectedRunAttempt?: string,
): ReadonlyMap<KnownFamily, DownloadedFamilyArtifactRecord> {
  assertNoSymlinkPath(receiptPath);
  const parsed = parseStrictJson(
    readFileSync(receiptPath, "utf8"),
  ) as ReleaseAssembleDownloadReceipt;
  assert.equal(parsed.schema, RELEASE_DOWNLOAD_RECEIPT_SCHEMA, "Download receipt schema mismatch");
  assert.equal(parsed.sha, sourceCommit, "Download receipt sha !== checked-out tag commit");
  if (expectedRunId) assert.equal(parsed.runId, expectedRunId, "Download receipt runId mismatch");
  if (expectedRunAttempt) {
    assert.equal(parsed.runAttempt, expectedRunAttempt, "Download receipt runAttempt mismatch");
  }
  assert.ok(Array.isArray(parsed.families), "Download receipt missing families array");
  const byFamily = new Map<KnownFamily, DownloadedFamilyArtifactRecord>();
  const names: KnownFamily[] = [];
  for (const item of parsed.families) {
    assert.ok(!byFamily.has(item.family), `Duplicate family in download receipt: ${item.family}`);
    byFamily.set(item.family, item);
    names.push(item.family);
  }
  assert.deepEqual(
    names,
    Array.from(expectedFamilies),
    "Download receipt families order/membership differs from selected release families",
  );
  assert.ok(Array.isArray(parsed.browsers), "Download receipt missing browsers array");
  assert.deepEqual(
    parsed.browsers.map((entry) => entry.engine),
    Array.from(BROWSER_ENGINES),
    "Download receipt must include all three browser engines",
  );
  const needsPair =
    expectedFamilies.includes(FAMILY.COREUTILS) || expectedFamilies.includes(FAMILY.FINDUTILS);
  if (needsPair) {
    assert.ok(parsed.pair, "Download receipt missing required pair qualification artifact");
  }
  return byFamily;
}

function resolveBrowserReceiptPath(browsersDir: string, engine: BrowserEngine): string {
  const flatPath = join(browsersDir, `browser-${engine}.json`);
  if (existsSync(flatPath)) return flatPath;
  const nestedPath = join(browsersDir, engine, `browser-${engine}.json`);
  if (existsSync(nestedPath)) return nestedPath;
  throw new Error(`Missing browser qualification receipt for ${engine} under ${browsersDir}`);
}

function verifyBrowserReceiptForEngine(
  browsersDir: string,
  engine: BrowserEngine,
  bundles: readonly VerifiedFamilyBundle[],
  sdkLockSha256: string,
  downloadRecords?: ReadonlyMap<KnownFamily, DownloadedFamilyArtifactRecord>,
  expectedRunId?: string,
  expectedRunAttempt?: string,
): VerifiedBrowserReceipt {
  const receiptPath = resolveBrowserReceiptPath(browsersDir, engine);
  assertNoSymlinkPath(receiptPath);
  const raw = parseStrictJson(readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
  assert.equal(raw.schema, BROWSER_RECEIPT_SCHEMA, `browser(${engine}) schema mismatch`);
  assert.equal(raw.engine, engine, `browser(${engine}) engine mismatch`);
  const version = assertNonEmptyString(raw.version, `browser(${engine}).version`);
  assert.equal(raw.sdkLockSha256, sdkLockSha256, `browser(${engine}) sdkLockSha256 mismatch`);
  const families = bundles.map((bundle) => bundle.manifest.family);
  assertBrowserHelperFetches(families, raw.observedAssetFetches);
  const expectedCases = acceptanceCasesForFamilies(families).map((entry) => entry.name);
  assert.ok(
    Array.isArray(raw.completedCases),
    `browser(${engine}) must record completedCases array`,
  );
  assert.deepEqual(
    raw.completedCases,
    expectedCases,
    `browser(${engine}) completedCases disagree with selected family acceptance suite`,
  );
  verifyConsumerQualificationEntries(raw.consumerQualification, engine, families);
  assert.ok(Array.isArray(raw.families), `browser(${engine}) missing families array`);
  assert.equal(
    raw.families.length,
    bundles.length,
    `browser(${engine}) family count (${raw.families.length}) !== bundle count (${bundles.length})`,
  );

  const verifiedFamilies: VerifiedBrowserReceipt["families"][number][] = [];
  for (let index = 0; index < bundles.length; index += 1) {
    const bundle = bundles[index]!;
    const entry = raw.families[index] as Record<string, unknown>;
    assert.equal(
      entry.family,
      bundle.manifest.family,
      `browser(${engine}) families[${index}] name mismatch`,
    );
    assert.equal(
      entry.manifestSha256,
      bundle.manifestSha256,
      `browser(${engine}) manifestSha256 mismatch for ${bundle.manifest.family}`,
    );
    assert.equal(
      entry.runId,
      bundle.manifest.runId,
      `browser(${engine}) runId mismatch for ${bundle.manifest.family}`,
    );
    assert.equal(
      entry.runAttempt,
      bundle.manifest.runAttempt,
      `browser(${engine}) runAttempt mismatch for ${bundle.manifest.family}`,
    );
    if (expectedRunId) {
      assert.equal(entry.runId, expectedRunId, `browser(${engine}) stale runId`);
    }
    if (expectedRunAttempt) {
      assert.equal(entry.runAttempt, expectedRunAttempt, `browser(${engine}) mixed runAttempt`);
    }
    const downloaded = downloadRecords?.get(bundle.manifest.family);
    if (downloaded) {
      assert.equal(
        entry.artifactId,
        downloaded.artifactId,
        `browser(${engine}) artifactId mismatch for ${bundle.manifest.family}`,
      );
      assert.equal(
        entry.artifactZipDigest,
        downloaded.zipDigest,
        `browser(${engine}) artifactZipDigest mismatch for ${bundle.manifest.family}`,
      );
    }
    verifiedFamilies.push({
      family: bundle.manifest.family,
      manifestSha256: bundle.manifestSha256,
      runId: bundle.manifest.runId,
      runAttempt: bundle.manifest.runAttempt,
      ...(downloaded
        ? { artifactId: downloaded.artifactId, artifactZipDigest: downloaded.zipDigest }
        : {}),
    });
  }
  return {
    engine,
    version,
    sdkLockSha256,
    families: verifiedFamilies,
    completedCases: raw.completedCases as readonly string[],
  };
}

function committedHardwareReceipts(
  repoRoot: string,
  family: KnownFamily,
  trackedBlobs: ReadonlyMap<string, string>,
): readonly HardwareReceiptFile[] {
  const prefix = `${HARDWARE_RECEIPT_ROOT}/${family}/`;
  return Array.from(trackedBlobs)
    .filter(([path]) => path.startsWith(prefix))
    .map(([path, oid]) => ({ path, text: runGit(repoRoot, ["cat-file", "blob", oid]) }));
}

export interface CommittedHardwareReceiptCheck {
  readonly repoRoot: string;
  readonly releaseCommit: string;
  /** Blob ids by path for every file tracked at `releaseCommit`. */
  readonly trackedBlobs: ReadonlyMap<string, string>;
  readonly family: KnownFamily;
  readonly releasedWasmSha256: ReadonlyMap<string, string>;
  readonly requirement: HardwareRequirement;
}

/**
 * Verify the hardware receipts committed at the release commit for one family, and return the
 * tests that did not pass for a known limitation.
 */
export function verifyCommittedHardwareReceipts(
  check: CommittedHardwareReceiptCheck,
): readonly KnownLimitationReport[] {
  const bound = verifyHardwareQualification({
    family: check.family,
    requirement: check.requirement,
    releasedWasmSha256: check.releasedWasmSha256,
    receipts: committedHardwareReceipts(check.repoRoot, check.family, check.trackedBlobs),
    isReleaseAncestor: (commit) => isGitAncestor(check.repoRoot, commit, check.releaseCommit),
  });
  return reportKnownLimitations(bound, check.requirement.knownLimitations);
}

function releasedWasmSha256(bundle: VerifiedFamilyBundle): ReadonlyMap<string, string> {
  const publicByName = new Map(bundle.manifest.publicFiles.map((file) => [file.filename, file]));
  return new Map(
    bundle.manifest.programs.map((program) => [
      program.id,
      publicByName.get(program.wasm)?.sha256 ?? "",
    ]),
  );
}

function resolvePairReceiptPath(explicitPath: string | undefined, bundlesDir: string): string {
  if (explicitPath) {
    assert.ok(existsSync(explicitPath), `Pair receipt does not exist: ${explicitPath}`);
    return explicitPath;
  }
  const siblingPath = join(bundlesDir, "..", "pair", "pair-qualification.json");
  if (existsSync(siblingPath)) return siblingPath;
  throw new Error("Missing required pair-qualify receipt for coreutils/findutils release");
}

function verifyBundlePairGuestSha(
  bundle: VerifiedFamilyBundle,
  wasmFilename: "echo.wasm" | "xargs.wasm",
  receiptShaField: "echoGuest" | "guest",
  expectedGuestSha256: string,
): void {
  const pairDir = join(bundle.bundleDir, "evidence", "pair-evidence");
  const rawWasmPath = join(pairDir, wasmFilename);
  const rawReceiptPath = join(pairDir, "receipt.json");
  assertNoSymlinkPath(rawWasmPath);
  assertNoSymlinkPath(rawReceiptPath);
  assert.ok(existsSync(rawWasmPath), `Bundle ${bundle.manifest.family} missing ${wasmFilename}`);
  assert.ok(
    existsSync(rawReceiptPath),
    `Bundle ${bundle.manifest.family} missing evidence/pair-evidence/receipt.json`,
  );
  const actualWasmSha = sha256Hex(readFileSync(rawWasmPath));
  assert.equal(
    expectedGuestSha256,
    actualWasmSha,
    `Pair receipt ${wasmFilename} sha256 disagrees with bundle evidence/pair-evidence/${wasmFilename}`,
  );
  const parsed = parseStrictJson(readFileSync(rawReceiptPath, "utf8")) as Record<
    string,
    { readonly sha256?: unknown } | undefined
  >;
  assert.equal(
    parsed[receiptShaField]?.sha256,
    actualWasmSha,
    `Bundle ${bundle.manifest.family} pair-evidence receipt disagrees with ${wasmFilename}`,
  );
}

export function verifyPairQualificationReceipt(
  receiptPath: string,
  bundlesByFamily: ReadonlyMap<KnownFamily, VerifiedFamilyBundle>,
  sourceCommit: string,
  sdkLockSha256: string,
  expectedRunId?: string,
  expectedRunAttempt?: string,
): void {
  assertNoSymlinkPath(receiptPath);
  const receipt = parseStrictJson(readFileSync(receiptPath, "utf8")) as PairQualificationReceipt;
  assert.equal(receipt.schema, PAIR_QUALIFICATION_SCHEMA, "Pair receipt schema mismatch");
  assert.equal(receipt.passed, true, "Pair qualification did not pass");
  assert.equal(receipt.sourceCommit, sourceCommit, "Pair receipt sourceCommit mismatch");
  assert.equal(receipt.sdkLockSha256, sdkLockSha256, "Pair receipt sdkLockSha256 mismatch");
  if (expectedRunId) assert.equal(receipt.runId, expectedRunId, "Pair receipt runId mismatch");
  if (expectedRunAttempt) {
    assert.equal(receipt.runAttempt, expectedRunAttempt, "Pair receipt runAttempt mismatch");
  }
  const coreutils = bundlesByFamily.get(FAMILY.COREUTILS);
  const findutils = bundlesByFamily.get(FAMILY.FINDUTILS);
  assertLowerHex64(receipt.echoGuestSha256, "pair.echoGuestSha256");
  assertLowerHex64(receipt.xargsGuestSha256, "pair.xargsGuestSha256");
  if (coreutils && findutils) {
    assert.equal(
      receipt.missingPeer,
      PAIR_PEERS.none,
      "Pair receipt must verify both bundles when selected",
    );
    assert.equal(
      receipt.coreutilsBundleManifestSha256,
      coreutils.manifestSha256,
      "Pair receipt coreutils manifestSha256 mismatch",
    );
    assert.equal(
      receipt.findutilsBundleManifestSha256,
      findutils.manifestSha256,
      "Pair receipt findutils manifestSha256 mismatch",
    );
    verifyBundlePairGuestSha(coreutils, "echo.wasm", "echoGuest", receipt.echoGuestSha256);
    verifyBundlePairGuestSha(findutils, "xargs.wasm", "guest", receipt.xargsGuestSha256);
    return;
  }
  if (coreutils) {
    assert.equal(
      receipt.missingPeer,
      PAIR_PEERS.findutils,
      "Pair receipt missingPeer must be findutils when only coreutils is selected",
    );
    assert.equal(
      receipt.coreutilsBundleManifestSha256,
      coreutils.manifestSha256,
      "Pair receipt coreutils manifestSha256 mismatch",
    );
    assert.equal(
      receipt.findutilsBundleManifestSha256,
      null,
      "Pair receipt findutils manifestSha256 must be null when only coreutils is selected",
    );
    verifyBundlePairGuestSha(coreutils, "echo.wasm", "echoGuest", receipt.echoGuestSha256);
    return;
  }
  if (findutils) {
    assert.equal(
      receipt.missingPeer,
      PAIR_PEERS.coreutils,
      "Pair receipt missingPeer must be coreutils when only findutils is selected",
    );
    assert.equal(
      receipt.findutilsBundleManifestSha256,
      findutils.manifestSha256,
      "Pair receipt findutils manifestSha256 mismatch",
    );
    assert.equal(
      receipt.coreutilsBundleManifestSha256,
      null,
      "Pair receipt coreutils manifestSha256 must be null when only findutils is selected",
    );
    verifyBundlePairGuestSha(findutils, "xargs.wasm", "guest", receipt.xargsGuestSha256);
  }
}

function listTrackedBlobsAtCommit(
  repoRoot: string,
  sourceCommit: string,
): ReadonlyMap<string, string> {
  const output = runGit(repoRoot, ["ls-tree", "-r", "-z", sourceCommit]);
  const blobs = new Map<string, string>();
  for (const record of output.split("\0")) {
    if (record.length === 0) continue;
    const tabIndex = record.indexOf("\t");
    assert.ok(tabIndex > 0, `Malformed git ls-tree record: ${record}`);
    const metaParts = record.slice(0, tabIndex).split(" ");
    assert.equal(metaParts.length, 3, `Malformed git ls-tree header: ${record}`);
    if (metaParts[1] !== "blob") continue;
    const oid = metaParts[2]!;
    const relPath = record.slice(tabIndex + 1);
    assertLowerHex40(oid, `git blob oid for ${relPath}`);
    blobs.set(relPath, oid);
  }
  return blobs;
}

function assertArchivedBlobMatchesCommit(
  family: KnownFamily,
  relPath: string,
  expectedOid: string,
  archivedFiles: ReadonlyMap<string, Buffer>,
): void {
  const archived = archivedFiles.get(relPath);
  assert.ok(archived, `Source archive for ${family} missing tracked file ${relPath}`);
  assert.equal(
    gitBlobSha1(archived),
    expectedOid,
    `Source archive for ${family} blob mismatch for ${relPath}`,
  );
}

function assertCorrespondingSourceCoversTaggedInputs(
  repoRoot: string,
  family: KnownFamily,
  trackedBlobs: ReadonlyMap<string, string>,
  archivedFiles: ReadonlyMap<string, Buffer>,
  resolveUpstreamArchives: typeof pinnedUpstreamArchivesForReleaseFamily,
): void {
  const { requiredFiles, requiredTrees, requiredTrackedPrefixes } =
    requiredSourceInputsForFamily(family);
  const requiredPrefixes = Array.from(
    new Set([
      `packages/${family}/`,
      ...requiredTrees.map((tree) => `${tree}/`),
      ...requiredTrackedPrefixes,
    ]),
  );
  for (const file of requiredFiles) {
    const expectedOid = trackedBlobs.get(file);
    assert.ok(expectedOid, `Tagged commit missing required file ${file} for ${family}`);
    assertArchivedBlobMatchesCommit(family, file, expectedOid, archivedFiles);
  }
  for (const [trackedPath, expectedOid] of trackedBlobs) {
    const matchesPrefix = requiredPrefixes.some((prefix) => trackedPath.startsWith(prefix));
    if (!matchesPrefix) continue;
    assertArchivedBlobMatchesCommit(family, trackedPath, expectedOid, archivedFiles);
  }
  for (const [archivedPath, archivedBytes] of archivedFiles) {
    const expectedOid = trackedBlobs.get(archivedPath);
    if (!expectedOid) continue;
    assert.equal(
      gitBlobSha1(archivedBytes),
      expectedOid,
      `Source archive for ${family} modified tracked file ${archivedPath}`,
    );
  }
  for (const archive of resolveUpstreamArchives(family, repoRoot)) {
    const entryPath = upstreamArchiveEntryPath(archive.sha256);
    const archived = archivedFiles.get(entryPath);
    assert.ok(
      archived,
      `Source archive for ${family} missing pinned upstream archive ${entryPath}`,
    );
    assert.equal(
      archived.byteLength,
      archive.bytes,
      `Upstream archive length mismatch: ${entryPath}`,
    );
    assert.equal(
      sha256Hex(archived),
      archive.sha256,
      `Upstream archive sha256 mismatch: ${entryPath}`,
    );
  }
}

function verifyFamilySourceArchiveAsData(
  bundle: VerifiedFamilyBundle,
  repoRoot: string,
  sourceCommit: string,
  commitTree: string,
  trackedBlobs: ReadonlyMap<string, string>,
  lock: WaffleSdkLock,
  spdxObj: PackageSpdxClosure,
  resolveUpstreamArchives: typeof pinnedUpstreamArchivesForReleaseFamily,
): { readonly archivePath: string; readonly receipt: CorrespondingSourceReceipt } {
  const family = bundle.manifest.family;
  const receiptPath = join(bundle.bundleDir, "evidence", "source-receipt.json");
  assertNoSymlinkPath(receiptPath);
  assert.ok(existsSync(receiptPath), `Bundle ${family} missing evidence/source-receipt.json`);
  const receipt = parseStrictJson(readFileSync(receiptPath, "utf8")) as CorrespondingSourceReceipt;
  assert.equal(
    receipt.schema,
    SOURCE_RECEIPT_SCHEMA,
    `Source receipt schema mismatch for ${family}`,
  );
  assert.equal(receipt.family, family, `Source receipt family mismatch for ${family}`);
  assert.equal(
    receipt.sourceCommit,
    sourceCommit,
    `Source receipt sourceCommit mismatch for ${family}`,
  );
  assert.equal(receipt.sourceTree, commitTree, `Source receipt commit tree mismatch for ${family}`);

  const archivePath = join(bundle.bundleDir, "sources", receipt.archiveFilename);
  assertNoSymlinkPath(archivePath);
  assert.ok(existsSync(archivePath), `Bundle ${family} missing sources/${receipt.archiveFilename}`);
  const archiveBytes = readFileSync(archivePath);
  const { files: archivedFiles, manifest } = verifyArchiveAgainstReceipt(
    archiveBytes,
    receipt,
    lock,
  );
  assert.equal(
    manifest.spdxSha256,
    sha256Hex(JSON.stringify(spdxObj)),
    `Source archive embedded SPDX digest disagrees with bundle evidence/spdx.json for ${family}`,
  );
  const expectedPublic = bundle.manifest.publicFiles
    .map((item) => ({
      path: item.filename,
      filename: item.filename,
      bytes: item.bytes,
      sha256: item.sha256,
      mediaType: item.mediaType,
    }))
    .toSorted((left, right) => left.path.localeCompare(right.path));
  assert.deepEqual(
    manifest.publicArtifacts,
    expectedPublic,
    `Source archive publicArtifacts disagrees with verified bundle public files for ${family}`,
  );
  assertCorrespondingSourceCoversTaggedInputs(
    repoRoot,
    family,
    trackedBlobs,
    archivedFiles,
    resolveUpstreamArchives,
  );
  return { archivePath, receipt };
}

function buildCanonicalReleasePrograms(bundle: VerifiedFamilyBundle): readonly ReleaseProgram[] {
  const byId = new Map(bundle.manifest.programs.map((program) => [program.id, program]));
  return RELEASE_PROGRAMS[bundle.manifest.family].map((programId) => {
    const entry = byId.get(programId);
    assert.ok(entry, `Bundle ${bundle.manifest.family} missing canonical program ${programId}`);
    return {
      id: entry.id,
      target: entry.target,
      path: entry.path,
      aliases: Array.from(entry.aliases),
      wasm: entry.wasm,
      gzip: entry.gzip,
      brotli: entry.brotli,
      copies: entry.copies,
      derivation: entry.derivation,
      prepared: entry.prepared as unknown as Readonly<Record<string, unknown>>,
      ...(entry.symbols ? { symbols: entry.symbols } : {}),
    };
  });
}

function buildReleaseFamilyEntry(
  bundle: VerifiedFamilyBundle,
  familySourceTree: string,
  spdxObj: PackageSpdxClosure,
  sourceReceipt: CorrespondingSourceReceipt,
): ReleaseFamily {
  const artifacts: ReleaseArtifact[] = bundle.manifest.publicFiles
    .toSorted((left, right) => left.filename.localeCompare(right.filename))
    .map((file) => ({
      filename: file.filename,
      path: file.logicalPath,
      bytes: file.bytes,
      sha256: file.sha256,
      mediaType: file.mediaType as ReleaseMediaType,
    }));
  return {
    name: bundle.manifest.family,
    sourceDirectory: `packages/${bundle.manifest.family}`,
    sourceTree: familySourceTree,
    waffleHostInterface: bundle.manifest.waffleHostInterface,
    programs: buildCanonicalReleasePrograms(bundle),
    artifacts,
    spdx: spdxObj as unknown as Readonly<Record<string, unknown>>,
    correspondingSource: {
      schema: SOURCE_RECEIPT_SCHEMA,
      filename: sourceReceipt.archiveFilename,
      bytes: sourceReceipt.archiveBytes,
      sha256: sourceReceipt.archiveSha256,
      manifestSha256: sourceReceipt.manifestSha256,
      sourceCommit: sourceReceipt.sourceCommit,
      sourceTree: familySourceTree,
    },
    payloads: bundle.manifest.payloads,
    requires: FAMILY_PAYLOAD_REQUIRES[bundle.manifest.family],
  };
}

const COPYLEFT_OPT_IN_SET: ReadonlySet<string> = new Set(COPYLEFT_OPT_IN_FAMILIES);

function verifyVerifiedLicenseTextMap(
  family: KnownFamily,
  spdx: PackageSpdxClosure,
  publicDigestMap: ReadonlyMap<string, string>,
  admittedLicenseFilenames: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  assert.ok(
    Array.isArray(spdx.licenseTexts) && spdx.licenseTexts.length > 0,
    `${family}: SPDX closure has no verified licenseTexts`,
  );
  const licenseTextMap = new Map<string, string>();
  for (const [index, entry] of spdx.licenseTexts.entries()) {
    const relPath = assertNonEmptyString(
      entry?.path,
      `${family}: spdx.licenseTexts[${index}].path`,
    );
    const digest = assertLowerHex64(entry?.sha256, `${family}: spdx.licenseTexts[${index}].sha256`);
    assert.ok(
      admittedLicenseFilenames.has(relPath),
      `${family}: spdx.licenseTexts[${index}] references non-license file "${relPath}"`,
    );
    const publicDigest = publicDigestMap.get(relPath);
    assert.ok(
      publicDigest !== undefined,
      `${family}: spdx.licenseTexts[${index}] missing from admitted public files (${relPath})`,
    );
    assert.equal(
      digest,
      publicDigest,
      `${family}: spdx.licenseTexts[${index}] digest disagrees with admitted public file (${relPath})`,
    );
    licenseTextMap.set(relPath, digest);
  }
  return licenseTextMap;
}

function verifyComponentLicenseRefs(
  family: KnownFamily,
  componentName: string,
  refs: readonly { readonly path?: unknown; readonly sha256?: unknown }[],
  admittedLicenseFilenames: ReadonlySet<string>,
  licenseTextMap: ReadonlyMap<string, string>,
  publicDigestMap: ReadonlyMap<string, string>,
): void {
  assert.ok(
    Array.isArray(refs) && refs.length > 0,
    `${family}:${componentName} missing verified license text bindings`,
  );
  for (const [index, ref] of refs.entries()) {
    const label = `${family}:${componentName}.licenseTexts[${index}]`;
    const relPath = assertNonEmptyString(ref?.path, `${label}.path`);
    const digest = assertLowerHex64(ref?.sha256, `${label}.sha256`);
    assert.ok(
      admittedLicenseFilenames.has(relPath),
      `${label} references non-license file "${relPath}"`,
    );
    const spdxDigest = licenseTextMap.get(relPath);
    assert.ok(
      spdxDigest !== undefined,
      `${label} path "${relPath}" is not present in spdx.licenseTexts`,
    );
    assert.equal(
      spdxDigest,
      digest,
      `${label} digest disagrees with spdx.licenseTexts (${relPath})`,
    );
    const publicDigest = publicDigestMap.get(relPath);
    assert.ok(
      publicDigest !== undefined,
      `${label} path "${relPath}" is not present in admitted public files`,
    );
    assert.equal(
      publicDigest,
      digest,
      `${label} digest disagrees with admitted public file (${relPath})`,
    );
  }
}

function rederiveFamilyLicenseClassification(
  bundle: VerifiedFamilyBundle,
  spdx: PackageSpdxClosure,
): FamilyLicenseClassification {
  const family = bundle.manifest.family;
  const expectedPolicy = COPYLEFT_OPT_IN_SET.has(family)
    ? SPDX_POLICY.COPYLEFT_OPT_IN
    : SPDX_POLICY.PERMISSIVE;
  assert.equal(spdx.policy, expectedPolicy, `${family}: SPDX policy mismatch`);
  assert.ok(spdx.components.length > 0, `${family}: SPDX closure has no components`);
  const publicDigestMap = new Map(
    bundle.manifest.publicFiles.map((file) => [file.filename, file.sha256]),
  );
  const admittedLicenseFilenames = admittedLicenseFilenamesForFamily(family);
  const licenseTextMap = verifyVerifiedLicenseTextMap(
    family,
    spdx,
    publicDigestMap,
    admittedLicenseFilenames,
  );

  const allBranches: string[] = [];
  let derivedCategory: LicenseCategory = LICENSE_CATEGORY.PERMISSIVE;
  for (const component of spdx.components) {
    const evaluated = evaluateSpdxExpression(
      component.declaredSpdx,
      expectedPolicy,
      `${family}:${component.name}`,
    );
    assert.equal(
      component.category,
      evaluated.category,
      `${family}:${component.name} category disagrees with evaluated declaredSpdx`,
    );
    assert.equal(
      component.effectiveSpdx,
      evaluated.effectiveSpdx,
      `${family}:${component.name} effectiveSpdx disagrees with evaluated declaredSpdx`,
    );
    assert.deepEqual(
      Array.from(component.selectedBranches),
      evaluated.selectedBranches,
      `${family}:${component.name} selectedBranches disagree with evaluated declaredSpdx`,
    );
    verifyComponentLicenseRefs(
      family,
      component.name,
      component.licenseTexts,
      admittedLicenseFilenames,
      licenseTextMap,
      publicDigestMap,
    );
    if (evaluated.category === LICENSE_CATEGORY.COPYLEFT) {
      derivedCategory = LICENSE_CATEGORY.COPYLEFT;
    }
    allBranches.push(...evaluated.selectedBranches);
  }

  assertGpl2OnlyCompatible(spdx.components, `${family} SPDX closure`);
  assertCategoryPermitted(derivedCategory, expectedPolicy, `${family} SPDX closure`);
  const derivedEffective = combineEffectiveSpdx(allBranches);
  assert.equal(
    spdx.effectiveSpdx,
    derivedEffective,
    `${family}: spdx.effectiveSpdx disagrees with derived component closure`,
  );
  assert.equal(
    spdx.category,
    derivedCategory,
    `${family}: spdx.category disagrees with derived component closure`,
  );
  const classificationCategory =
    derivedCategory === LICENSE_CATEGORY.PERMISSIVE
      ? LICENSE_POLICY.permissive
      : LICENSE_POLICY.copyleft;
  return {
    family,
    category: classificationCategory,
    expression: derivedEffective,
  };
}

function buildLicenseGate(
  bundles: readonly VerifiedFamilyBundle[],
  spdxByFamily: ReadonlyMap<KnownFamily, PackageSpdxClosure>,
): Readonly<Record<string, unknown>> {
  const classifications = bundles.map((bundle) =>
    rederiveFamilyLicenseClassification(bundle, spdxByFamily.get(bundle.manifest.family)!),
  );
  validateBaseLicensePolicy(classifications, BASE_FAMILIES);
  return {
    passed: true,
    basePolicy: LICENSE_POLICY.permissive,
    families: classifications,
  };
}

function resolveReleaseGitIdentity(
  repoRoot: string,
  options: AssembleReleaseOptions,
): { readonly sourceCommit: string; readonly version: string; readonly commitTree: string } {
  if (options.skipTagCheckoutCheck) {
    const version = parseReleaseTagVersion(options.tag);
    const sourceCommit = options.sourceCommitOverride ?? runGit(repoRoot, ["rev-parse", "HEAD"]);
    assertLowerHex40(sourceCommit, "sourceCommit");
    const commitTree = runGit(repoRoot, ["rev-parse", "--verify", `${sourceCommit}^{tree}`]);
    return { sourceCommit, version, commitTree };
  }
  const { sourceCommit, version } = verifyCleanAnnotatedTagCheckout(repoRoot, options.tag, {
    mainRef: options.mainRef,
  });
  const commitTree = runGit(repoRoot, ["rev-parse", "--verify", `${sourceCommit}^{tree}`]);
  return { sourceCommit, version, commitTree };
}

/**
 * Assemble verified family bundles, browser receipts, pair receipt, and corresponding-source
 * archives into a deterministic, publish-ready `waffle-program-release/6` directory.
 */
export function assembleProgramRelease(options: AssembleReleaseOptions): AssembledReleaseResult {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const isPublish = options.operation === RELEASE_OPERATIONS.publish;
  const selectedFamilies = parseReleaseFamiliesSelection(options.familiesRaw, isPublish);
  if (isPublish) {
    const selectedSet = new Set<KnownFamily>(selectedFamilies);
    const missing = CANONICAL_FAMILIES.filter((family) => !selectedSet.has(family));
    assert.equal(
      missing.length,
      0,
      `Live publication requires all ${CANONICAL_FAMILIES.length} canonical families`,
    );
  }

  const { sourceCommit, version, commitTree } = resolveReleaseGitIdentity(repoRoot, options);
  if (options.expectedSourceCommit) {
    assert.equal(
      sourceCommit,
      options.expectedSourceCommit,
      `Resolved sourceCommit ${sourceCommit} !== preflight source_commit ${options.expectedSourceCommit}`,
    );
  }
  const lockBytes = readFileSync(join(repoRoot, "waffle-sdk.lock.json"));
  const sdkLockSha256 = sha256Hex(lockBytes);
  if (options.expectedSdkLockSha256) {
    assert.equal(
      sdkLockSha256,
      options.expectedSdkLockSha256,
      `Checked-out waffle-sdk.lock.json (${sdkLockSha256}) !== preflight sdk_lock_sha256 (${options.expectedSdkLockSha256})`,
    );
  }
  const lock: WaffleSdkLock = readCommittedSdkLock(repoRoot);

  if (process.env.GITHUB_ACTIONS === "true" && !options.downloadReceiptPath) {
    throw new Error("--download-receipt is required under GITHUB_ACTIONS=true");
  }
  const downloadRecords = options.downloadReceiptPath
    ? parseDownloadReceipt(
        resolve(options.downloadReceiptPath),
        selectedFamilies,
        sourceCommit,
        options.expectedRunId,
        options.expectedRunAttempt,
      )
    : undefined;

  // 1. Independently verify every family bundle directory (never merging before verification).
  const expectedReleaseTag =
    options.expectedReleaseTag ?? (process.env.GITHUB_ACTIONS === "true" ? options.tag : undefined);
  const bundles: VerifiedFamilyBundle[] = [];
  const bundlesByFamily = new Map<KnownFamily, VerifiedFamilyBundle>();
  const spdxByFamily = new Map<KnownFamily, PackageSpdxClosure>();
  for (const family of selectedFamilies) {
    const bundle = verifyFamilyBundleDirectory(join(resolve(options.bundlesDir), family), family, {
      repoRoot,
      expectedSdkLockSha256: sdkLockSha256,
      expectedWaffleHostInterface: lock.runtime.waffleHostInterface,
      expectedSourceCommit: sourceCommit,
      ...(expectedReleaseTag ? { expectedReleaseTag } : {}),
      ...(options.expectedRunId ? { expectedRunId: options.expectedRunId } : {}),
      ...(options.expectedRunAttempt ? { expectedRunAttempt: options.expectedRunAttempt } : {}),
      requireColdBuild: true,
      allowPartialSkipBuild: false,
    });
    assert.equal(
      bundle.manifest.qualificationMode,
      QUALIFICATION_MODE.FULL,
      `Release assembly requires cold full build for ${family} (got ${bundle.manifest.qualificationMode})`,
    );
    const spdxObj = parseStrictJson(
      readFileSync(join(bundle.bundleDir, "evidence", "spdx.json"), "utf8"),
    ) as PackageSpdxClosure;
    bundles.push(bundle);
    bundlesByFamily.set(family, bundle);
    spdxByFamily.set(family, spdxObj);
  }

  // 2. Verify all three browser qualification receipts (Chromium, Firefox, WebKit).
  for (const engine of BROWSER_ENGINES) {
    verifyBrowserReceiptForEngine(
      resolve(options.browsersDir),
      engine,
      bundles,
      sdkLockSha256,
      downloadRecords,
      options.expectedRunId,
      options.expectedRunAttempt,
    );
  }

  // 3. Verify pair qualification receipt when coreutils or findutils is selected.
  const needsPair =
    selectedFamilies.includes(FAMILY.COREUTILS) || selectedFamilies.includes(FAMILY.FINDUTILS);
  if (needsPair) {
    const pairPath = resolvePairReceiptPath(options.pairReceiptPath, resolve(options.bundlesDir));
    verifyPairQualificationReceipt(
      pairPath,
      bundlesByFamily,
      sourceCommit,
      sdkLockSha256,
      options.expectedRunId,
      options.expectedRunAttempt,
    );
  }

  // 4. Bind committed hardware receipts to the released wasm for every required profile.
  const trackedBlobs = listTrackedBlobsAtCommit(repoRoot, sourceCommit);
  const hardwareRequirementFor =
    options.hardwareRequirement ??
    ((family: KnownFamily) => QUALIFICATION_POLICY_BY_FAMILY[family].hardware);
  const knownLimitations = bundles.flatMap((bundle) =>
    verifyCommittedHardwareReceipts({
      repoRoot,
      releaseCommit: sourceCommit,
      trackedBlobs,
      family: bundle.manifest.family,
      releasedWasmSha256: releasedWasmSha256(bundle),
      requirement: hardwareRequirementFor(bundle.manifest.family),
    }),
  );

  // 5. Verify corresponding-source archives strictly AS DATA against tagged Git tree and lock.
  const resolveUpstreamArchives =
    options.resolveUpstreamArchives ?? pinnedUpstreamArchivesForReleaseFamily;
  const releaseFamilies: ReleaseFamily[] = [];
  const sourceArchivePaths: { readonly filename: string; readonly fullPath: string }[] = [];
  for (const bundle of bundles) {
    const family = bundle.manifest.family;
    const expectedSourceTree = runGit(repoRoot, [
      "rev-parse",
      `${sourceCommit}:packages/${family}`,
    ]);
    assert.equal(
      bundle.manifest.sourceTree,
      expectedSourceTree,
      `Bundle ${family} sourceTree disagrees with tagged Git tree`,
    );
    assertNoticesNameSource(
      family,
      readFileSync(join(bundle.publicDir, `${family}-NOTICES.txt`), "utf8"),
      { repoRoot, sourceCommit, releaseTag: bundle.manifest.releaseTag },
    );
    const spdxObj = spdxByFamily.get(family)!;
    const verifiedSource = verifyFamilySourceArchiveAsData(
      bundle,
      repoRoot,
      sourceCommit,
      commitTree,
      trackedBlobs,
      lock,
      spdxObj,
      resolveUpstreamArchives,
    );
    sourceArchivePaths.push({
      filename: verifiedSource.receipt.archiveFilename,
      fullPath: verifiedSource.archivePath,
    });
    releaseFamilies.push(
      buildReleaseFamilyEntry(bundle, expectedSourceTree, spdxObj, verifiedSource.receipt),
    );
  }

  // 6. Build and validate the deterministic catalog (no run IDs / browser evidence).
  const rawCatalog: ProgramReleaseCatalog = {
    schema: RELEASE_SCHEMA_VERSION,
    operation: options.operation,
    tag: options.tag,
    version,
    sourceCommit,
    dirty: false,
    tagState: TAG_STATES.cleanAnnotated,
    assetBase: expectedAssetBase(options.tag),
    runtime: {
      name: SDK_LOCK_CONSTANTS.runtimePackageName,
      version: lock.runtime.version,
      url: lock.runtime.url,
      bytes: lock.runtime.bytes,
      sha256: lock.runtime.sha256,
      waffleHostInterface: lock.runtime.waffleHostInterface,
      commit: lock.runtime.kernelCommit,
    },
    wafflify: {
      target: lock.wafflify.target,
      tag: lock.wafflify.tag,
      archive: {
        filename: lock.wafflify.filename,
        bytes: lock.wafflify.bytes,
        sha256: lock.wafflify.sha256,
        mediaType: MEDIA_TYPES.gzip,
      },
      revision: lock.wafflify.revision,
      interruptRevision: lock.wafflify.interruptRevision,
    },
    licenseGate: buildLicenseGate(bundles, spdxByFamily),
    baseFamilies: BASE_FAMILIES,
    families: releaseFamilies,
  };
  const validatedCatalog = validateReleaseCatalog(rawCatalog, { requireFullSet: isPublish });

  // 7. Project flat immutable assets directory cleanly and verify exact projected hashes.
  const outDir = resolve(options.outDir);
  const assetsDir = join(outDir, "assets");
  rmSync(assetsDir, { recursive: true, force: true });
  mkdirSync(assetsDir, { recursive: true });

  let payloadCount = 0;
  for (const bundle of bundles) {
    for (const file of bundle.manifest.publicFiles) {
      const destPath = join(assetsDir, file.filename);
      assert.ok(!existsSync(destPath), `Duplicate projected filename: ${file.filename}`);
      copyFileSync(join(bundle.publicDir, file.filename), destPath);
      const projectedBytes = readFileSync(destPath);
      assert.equal(projectedBytes.byteLength, file.bytes, `Projected size drift: ${file.filename}`);
      assert.equal(
        sha256Hex(projectedBytes),
        file.sha256,
        `Projected hash drift: ${file.filename}`,
      );
      payloadCount += 1;
    }
  }
  for (const source of sourceArchivePaths) {
    const destPath = join(assetsDir, source.filename);
    assert.ok(!existsSync(destPath), `Duplicate projected source archive: ${source.filename}`);
    copyFileSync(source.fullPath, destPath);
  }

  const { sums, sourceSums } = computeReleaseSums(validatedCatalog);
  writeFileSync(join(assetsDir, releaseFiles.sums), sums);
  writeFileSync(join(assetsDir, releaseFiles.sourceSums), sourceSums);

  const catalogJson = `${JSON.stringify(validatedCatalog, null, 2)}\n`;
  const catalogBytes = Buffer.from(catalogJson, "utf8");
  const catalogSha256 = sha256Hex(catalogBytes);
  assertLowerHex64(catalogSha256, "catalogSha256");
  assertPositiveSafeInt(catalogBytes.byteLength, "catalogBytes");
  writeFileSync(join(assetsDir, releaseFiles.manifest), catalogBytes);
  writeFileSync(join(assetsDir, releaseFiles.catalog), catalogBytes);

  const result: AssembledReleaseResult = {
    schema: "waffle-release-assembly/1",
    tag: options.tag,
    version,
    operation: options.operation,
    sourceCommit,
    kernelCommit: lock.runtime.kernelCommit,
    sdkLockSha256,
    assetsDir,
    catalogSha256,
    catalogBytes: catalogBytes.byteLength,
    families: selectedFamilies,
    payloadCount,
    sourceArchiveCount: sourceArchivePaths.length,
    knownLimitations,
  };
  writeFileSync(join(outDir, "assembly-receipt.json"), `${JSON.stringify(result, null, 2)}\n`);
  if (options.githubOutputPath) {
    appendFileSync(options.githubOutputPath, `catalog_sha256=${catalogSha256}\n`);
  }
  return result;
}

function parseAssembleCliArgs(argv: readonly string[]): AssembleReleaseOptions {
  let tag: string | undefined;
  let familiesRaw = "all";
  let operation: ReleaseOperation = RELEASE_OPERATIONS.dryRun;
  let bundlesDir: string | undefined;
  let browsersDir: string | undefined;
  let pairReceiptPath: string | undefined;
  let downloadReceiptPath: string | undefined;
  let outDir: string | undefined;
  let githubOutputPath: string | undefined;
  let expectedSourceCommit: string | undefined;
  let expectedSdkLockSha256: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tag") tag = argv[++i];
    else if (arg === "--families") familiesRaw = argv[++i] ?? "";
    else if (arg === "--operation") {
      const rawOp = argv[++i];
      assert.ok(
        rawOp === RELEASE_OPERATIONS.dryRun || rawOp === RELEASE_OPERATIONS.publish,
        `Invalid --operation: ${String(rawOp)}`,
      );
      operation = rawOp;
    } else if (arg === "--bundles-dir") bundlesDir = argv[++i];
    else if (arg === "--browsers-dir") browsersDir = argv[++i];
    else if (arg === "--pair-receipt") pairReceiptPath = argv[++i];
    else if (arg === "--download-receipt") downloadReceiptPath = argv[++i];
    else if (arg === "--out-dir") outDir = argv[++i];
    else if (arg === "--github-output") githubOutputPath = argv[++i];
    else if (arg === "--expected-source-commit") expectedSourceCommit = argv[++i];
    else if (arg === "--expected-sdk-lock-sha256") expectedSdkLockSha256 = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }

  assert.ok(tag, "Missing --tag");
  assert.ok(bundlesDir, "Missing --bundles-dir");
  assert.ok(browsersDir, "Missing --browsers-dir");
  assert.ok(outDir, "Missing --out-dir");
  return {
    tag,
    familiesRaw,
    operation,
    bundlesDir: resolve(bundlesDir),
    browsersDir: resolve(browsersDir),
    pairReceiptPath: pairReceiptPath ? resolve(pairReceiptPath) : undefined,
    downloadReceiptPath: downloadReceiptPath ? resolve(downloadReceiptPath) : undefined,
    outDir: resolve(outDir),
    githubOutputPath: githubOutputPath ? resolve(githubOutputPath) : undefined,
    expectedSourceCommit: expectedSourceCommit
      ? assertLowerHex40(expectedSourceCommit, "--expected-source-commit")
      : undefined,
    expectedSdkLockSha256: expectedSdkLockSha256
      ? assertLowerHex64(expectedSdkLockSha256, "--expected-sdk-lock-sha256")
      : undefined,
    expectedRunId: process.env.GITHUB_RUN_ID,
    expectedRunAttempt: process.env.GITHUB_RUN_ATTEMPT,
  };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url;

if (isEntrypoint) {
  const args = parseAssembleCliArgs(process.argv.slice(2));
  const result = assembleProgramRelease(args);
  console.log(JSON.stringify(result, null, 2));
}
