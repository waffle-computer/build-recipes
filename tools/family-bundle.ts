import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  browserHelpers,
  deriveUpstreamsFromSourceLock,
  QUALIFICATION_MODE,
  readFamilyInventory,
  requiredColdEvidencePathsForFamily,
  requiredGatesForFamily,
  type PackageInventoryProgram,
  type QualificationMode,
} from "./family-spec.ts";
import { computeFamilyInputDigest } from "./staged-cache/program-key.ts";
import {
  assertLowerHex40,
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  assertPositiveSafeInt,
  parseStrictJson,
} from "./json-strict.ts";
import {
  admitProgramArtifacts,
  assertCanonicalLogicalPath,
  type PreparedReceipt,
} from "./program-admission.ts";
import { SPDX_CLOSURE_SCHEMA, SPDX_COMPONENT_ROLE } from "./program-license-closure.ts";
import { normalizeUpstreamLicenseLabel } from "./program-spdx.ts";
import {
  assertBlenderCommand,
  assertBtopCommand,
  assertMountPath,
  BLENDER_PROGRAM_ID,
  BTOP_PROGRAM_ID,
  expectedMediaTypeForFilename,
  parseProgramCopies,
  RELEASE_PROGRAMS,
  releaseWasmFile,
  requiredTargetsForFamily,
  WASI_TARGETS,
  type KnownFamily,
  type ReleasePayload,
  type ReleaseWasmFile,
  type WasiTargetName,
} from "./release-schema.ts";
import { assertNoSymlinkPath } from "./runtime-bootstrap.ts";

export const FAMILY_BUNDLE_SCHEMA = "waffle-family-bundle/3" as const;

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "..");
const VALID_WASI_TARGETS = new Set<string>(Object.values(WASI_TARGETS));
const VALID_QUALIFICATION_MODES = new Set<string>(Object.values(QUALIFICATION_MODE));
const MANIFEST_KEYS = [
  "schema",
  "qualificationMode",
  "family",
  "sourceDirectory",
  "sourceCommit",
  "sourceTree",
  "inputDigest",
  "releaseTag",
  "runId",
  "runAttempt",
  "waffleHostInterface",
  "sdkLockSha256",
  "programs",
  "publicFiles",
  "evidenceFiles",
  "spdxSha256",
  "gates",
  "payloads",
] as const;
const EVIDENCE_FILE_KEYS = ["path", "bytes", "sha256"] as const;
const ALLOWED_TOP_LEVEL_DIRS = new Set(["public", "evidence", "sources"]);
const PROGRAM_KEYS = [
  "id",
  "target",
  "path",
  "aliases",
  "wasm",
  "gzip",
  "brotli",
  "copies",
  "derivation",
  "prepared",
  "symbols",
] as const;
const PUBLIC_FILE_KEYS = ["logicalPath", "filename", "bytes", "sha256", "mediaType"] as const;
const GATE_KEYS = ["name", "passed"] as const;
const PAYLOAD_KEYS = ["name", "filename", "mountPath", "descriptor"] as const;
const PAYLOAD_DESCRIPTOR_KEYS = [
  "compressedBytes",
  "compressedSha256",
  "tarBytes",
  "payloadCount",
  "payloadBytes",
] as const;

export interface FamilyBundleProgramRecord {
  readonly id: string;
  readonly target: WasiTargetName;
  readonly path: string;
  readonly aliases: readonly string[];
  readonly wasm: string;
  readonly gzip: string;
  readonly brotli: string;
  readonly copies: readonly ReleaseWasmFile[];
  readonly derivation: string;
  readonly prepared: PreparedReceipt;
  readonly symbols?: string;
}

export interface FamilyBundlePublicFile {
  readonly logicalPath: string;
  readonly filename: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mediaType: string;
}

export interface FamilyBundleGateResult {
  readonly name: string;
  readonly passed: boolean;
}

export interface FamilyBundleEvidenceFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface FamilyBundleManifest {
  readonly schema: typeof FAMILY_BUNDLE_SCHEMA;
  readonly qualificationMode: QualificationMode;
  readonly family: KnownFamily;
  readonly sourceDirectory: string;
  readonly sourceCommit: string;
  readonly sourceTree: string;
  readonly inputDigest?: string;
  readonly releaseTag?: string;
  readonly runId: string;
  readonly runAttempt: string;
  readonly waffleHostInterface: number;
  readonly sdkLockSha256: string;
  readonly programs: readonly FamilyBundleProgramRecord[];
  readonly publicFiles: readonly FamilyBundlePublicFile[];
  readonly evidenceFiles?: readonly FamilyBundleEvidenceFile[];
  readonly spdxSha256: string;
  readonly gates: readonly FamilyBundleGateResult[];
  readonly payloads: readonly ReleasePayload[];
}

export interface VerifyFamilyBundleOptions {
  readonly repoRoot?: string;
  readonly expectedSdkLockSha256?: string;
  readonly expectedWaffleHostInterface?: number;
  readonly expectedRunId?: string;
  readonly expectedRunAttempt?: string;
  readonly expectedSourceCommit?: string;
  readonly expectedReleaseTag?: string;
  readonly requireColdBuild?: boolean;
  readonly allowPartialSkipBuild?: boolean;
}

export interface VerifiedFamilyBundle {
  readonly bundleDir: string;
  readonly publicDir: string;
  readonly manifest: FamilyBundleManifest;
  readonly manifestSha256: string;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertCanonicalAbsolutePath(value: string, label: string): void {
  assert.ok(value.startsWith("/"), `${label} must be an absolute path: ${value}`);
  assert.ok(!value.endsWith("/"), `${label} must not end with "/": ${value}`);
  assert.ok(!value.includes("\\"), `${label} must not contain backslashes: ${value}`);
  assert.ok(!value.includes("\0"), `${label} must not contain NUL bytes: ${value}`);
  assert.ok(!value.includes("//"), `${label} must not contain empty path segments: ${value}`);
  const segments = value.slice(1).split("/");
  for (const segment of segments) {
    assert.ok(
      segment.length > 0 && segment !== "." && segment !== "..",
      `${label} contains non-canonical segment "${segment}": ${value}`,
    );
  }
}

function assertRegularNonEmptyFile(filePath: string, label: string): Buffer {
  assertNoSymlinkPath(filePath);
  assert.ok(existsSync(filePath), `${label} does not exist: ${filePath}`);
  assert.ok(lstatSync(filePath).isFile(), `${label} must be a regular file: ${filePath}`);
  const bytes = readFileSync(filePath);
  assert.ok(bytes.byteLength > 0, `${label} must be non-empty: ${filePath}`);
  return bytes;
}

function parseProgramRecord(value: unknown, index: number): FamilyBundleProgramRecord {
  const obj = assertPlainObject(value, `manifest.programs[${index}]`, PROGRAM_KEYS);
  const id = assertNonEmptyString(obj.id, `manifest.programs[${index}].id`);
  const target = assertNonEmptyString(obj.target, `manifest.programs[${index}].target`);
  assert.ok(VALID_WASI_TARGETS.has(target), `Unsupported WASI target: ${target}`);
  const installPath = assertNonEmptyString(obj.path, `manifest.programs[${index}].path`);
  assertCanonicalAbsolutePath(installPath, `manifest.programs[${index}].path`);
  assert.ok(Array.isArray(obj.aliases), `manifest.programs[${index}].aliases must be an array`);
  const aliases = obj.aliases.map((alias, aliasIndex) => {
    const text = assertNonEmptyString(alias, `manifest.programs[${index}].aliases[${aliasIndex}]`);
    assertCanonicalAbsolutePath(text, `manifest.programs[${index}].aliases[${aliasIndex}]`);
    return text;
  });
  const symbols =
    obj.symbols === undefined
      ? undefined
      : assertNonEmptyString(obj.symbols, `manifest.programs[${index}].symbols`);
  assert.ok(
    typeof obj.prepared === "object" && obj.prepared !== null && !Array.isArray(obj.prepared),
    `manifest.programs[${index}].prepared must be an object`,
  );
  return {
    id,
    target: target as WasiTargetName,
    path: installPath,
    aliases,
    wasm: assertNonEmptyString(obj.wasm, `manifest.programs[${index}].wasm`),
    gzip: assertNonEmptyString(obj.gzip, `manifest.programs[${index}].gzip`),
    brotli: assertNonEmptyString(obj.brotli, `manifest.programs[${index}].brotli`),
    copies: parseProgramCopies(obj.copies, id, `manifest.programs[${index}].copies`),
    derivation: assertNonEmptyString(obj.derivation, `manifest.programs[${index}].derivation`),
    prepared: obj.prepared as PreparedReceipt,
    ...(symbols !== undefined ? { symbols } : {}),
  };
}

function parsePublicFileRecord(value: unknown, index: number): FamilyBundlePublicFile {
  const obj = assertPlainObject(value, `manifest.publicFiles[${index}]`, PUBLIC_FILE_KEYS);
  const logicalPath = assertNonEmptyString(
    obj.logicalPath,
    `manifest.publicFiles[${index}].logicalPath`,
  );
  assertCanonicalLogicalPath(logicalPath);
  return {
    logicalPath,
    filename: assertNonEmptyString(obj.filename, `manifest.publicFiles[${index}].filename`),
    bytes: assertPositiveSafeInt(obj.bytes, `manifest.publicFiles[${index}].bytes`),
    sha256: assertLowerHex64(obj.sha256, `manifest.publicFiles[${index}].sha256`),
    mediaType: assertNonEmptyString(obj.mediaType, `manifest.publicFiles[${index}].mediaType`),
  };
}

function parseGateResult(value: unknown, index: number): FamilyBundleGateResult {
  const obj = assertPlainObject(value, `manifest.gates[${index}]`, GATE_KEYS);
  const name = assertNonEmptyString(obj.name, `manifest.gates[${index}].name`);
  assert.equal(typeof obj.passed, "boolean", `manifest.gates[${index}].passed must be boolean`);
  return { name, passed: obj.passed as boolean };
}

function parsePayloadRecord(value: unknown, index: number): ReleasePayload {
  const label = `manifest.payloads[${index}]`;
  const obj = assertPlainObject(value, label, PAYLOAD_KEYS);
  const descriptor = assertPlainObject(
    obj.descriptor,
    `${label}.descriptor`,
    PAYLOAD_DESCRIPTOR_KEYS,
  );
  return {
    name: assertNonEmptyString(obj.name, `${label}.name`),
    filename: assertNonEmptyString(obj.filename, `${label}.filename`),
    mountPath: assertMountPath(obj.mountPath, `${label}.mountPath`),
    descriptor: {
      compressedBytes: assertPositiveSafeInt(
        descriptor.compressedBytes,
        `${label}.descriptor.compressedBytes`,
      ),
      compressedSha256: assertLowerHex64(
        descriptor.compressedSha256,
        `${label}.descriptor.compressedSha256`,
      ),
      tarBytes: assertPositiveSafeInt(descriptor.tarBytes, `${label}.descriptor.tarBytes`),
      payloadCount: assertPositiveSafeInt(
        descriptor.payloadCount,
        `${label}.descriptor.payloadCount`,
      ),
      payloadBytes: assertPositiveSafeInt(
        descriptor.payloadBytes,
        `${label}.descriptor.payloadBytes`,
      ),
    },
  };
}

function parseEvidenceFileRecord(value: unknown, index: number): FamilyBundleEvidenceFile {
  const obj = assertPlainObject(value, `manifest.evidenceFiles[${index}]`, EVIDENCE_FILE_KEYS);
  const relPath = assertNonEmptyString(obj.path, `manifest.evidenceFiles[${index}].path`);
  assert.ok(
    relPath.startsWith("evidence/") || relPath.startsWith("sources/"),
    `manifest.evidenceFiles[${index}].path must be under evidence/ or sources/: ${relPath}`,
  );
  assert.notEqual(relPath, "evidence/manifest.json", "manifest.evidenceFiles must not list itself");
  assertCanonicalLogicalPath(relPath);
  return {
    path: relPath,
    bytes: assertPositiveSafeInt(obj.bytes, `manifest.evidenceFiles[${index}].bytes`),
    sha256: assertLowerHex64(obj.sha256, `manifest.evidenceFiles[${index}].sha256`),
  };
}

function parseBundleManifest(rawText: string, expectedFamily: KnownFamily): FamilyBundleManifest {
  const parsed = assertPlainObject(
    parseStrictJson(rawText),
    "family bundle manifest",
    MANIFEST_KEYS,
  );
  assert.equal(parsed.schema, FAMILY_BUNDLE_SCHEMA, "Unexpected family bundle schema");
  const qualificationMode = assertNonEmptyString(
    parsed.qualificationMode,
    "manifest.qualificationMode",
  );
  assert.ok(
    VALID_QUALIFICATION_MODES.has(qualificationMode),
    `Invalid qualificationMode: ${qualificationMode}`,
  );
  assert.equal(
    parsed.family,
    expectedFamily,
    `Bundle family ${String(parsed.family)} !== expected ${expectedFamily}`,
  );
  assert.equal(parsed.sourceDirectory, `packages/${expectedFamily}`);
  const sourceCommit = assertLowerHex40(parsed.sourceCommit, "manifest.sourceCommit");
  const sourceTree = assertLowerHex40(parsed.sourceTree, "manifest.sourceTree");
  const inputDigest =
    parsed.inputDigest === undefined
      ? undefined
      : assertLowerHex64(parsed.inputDigest, "manifest.inputDigest");
  const releaseTag =
    parsed.releaseTag === undefined
      ? undefined
      : assertNonEmptyString(parsed.releaseTag, "manifest.releaseTag");
  const runId = assertNonEmptyString(parsed.runId, "manifest.runId");
  const runAttempt = assertNonEmptyString(parsed.runAttempt, "manifest.runAttempt");
  const waffleHostInterface = assertPositiveSafeInt(
    parsed.waffleHostInterface,
    "manifest.waffleHostInterface",
  );
  const sdkLockSha256 = assertLowerHex64(parsed.sdkLockSha256, "manifest.sdkLockSha256");
  const spdxSha256 = assertLowerHex64(parsed.spdxSha256, "manifest.spdxSha256");
  assert.ok(Array.isArray(parsed.programs), "manifest.programs must be an array");
  assert.ok(Array.isArray(parsed.publicFiles), "manifest.publicFiles must be an array");
  assert.ok(Array.isArray(parsed.gates), "manifest.gates must be an array");
  const evidenceFiles =
    parsed.evidenceFiles === undefined
      ? undefined
      : (() => {
          assert.ok(Array.isArray(parsed.evidenceFiles), "manifest.evidenceFiles must be an array");
          return parsed.evidenceFiles.map(parseEvidenceFileRecord);
        })();
  assert.ok(Array.isArray(parsed.payloads), "manifest.payloads must be an array");
  return {
    schema: FAMILY_BUNDLE_SCHEMA,
    qualificationMode: qualificationMode as QualificationMode,
    family: expectedFamily,
    sourceDirectory: `packages/${expectedFamily}`,
    sourceCommit,
    sourceTree,
    ...(inputDigest !== undefined ? { inputDigest } : {}),
    ...(releaseTag !== undefined ? { releaseTag } : {}),
    runId,
    runAttempt,
    waffleHostInterface,
    sdkLockSha256,
    programs: parsed.programs.map(parseProgramRecord),
    publicFiles: parsed.publicFiles.map(parsePublicFileRecord),
    ...(evidenceFiles !== undefined ? { evidenceFiles } : {}),
    spdxSha256,
    gates: parsed.gates.map(parseGateResult),
    payloads: parsed.payloads.map(parsePayloadRecord),
  };
}

function verifyExpectedBindings(
  manifest: FamilyBundleManifest,
  options: VerifyFamilyBundleOptions,
): void {
  if (options.requireColdBuild) {
    assert.equal(
      manifest.qualificationMode,
      QUALIFICATION_MODE.FULL,
      `Bundle ${manifest.family} must be built cold ("full"), got "${manifest.qualificationMode}"`,
    );
  }
  const isFullQualification =
    manifest.qualificationMode === QUALIFICATION_MODE.FULL ||
    manifest.qualificationMode === QUALIFICATION_MODE.STAGED_CACHE_RESTORE;
  if (!isFullQualification && !options.allowPartialSkipBuild) {
    throw new Error(
      `Bundle ${manifest.family} was emitted in "${manifest.qualificationMode}" mode and is not a full qualification bundle`,
    );
  }
  if (options.expectedReleaseTag !== undefined) {
    assert.equal(
      manifest.releaseTag,
      options.expectedReleaseTag,
      `Bundle ${manifest.family} releaseTag "${String(manifest.releaseTag)}" !== expected "${options.expectedReleaseTag}"`,
    );
  }
  if (options.expectedSdkLockSha256 !== undefined) {
    assert.equal(
      manifest.sdkLockSha256,
      options.expectedSdkLockSha256,
      `Bundle ${manifest.family} sdkLockSha256 differs from committed waffle-sdk.lock.json`,
    );
  }
  if (options.expectedWaffleHostInterface !== undefined) {
    assert.equal(
      manifest.waffleHostInterface,
      options.expectedWaffleHostInterface,
      `Bundle ${manifest.family} waffleHostInterface differs from committed SDK lock`,
    );
  }
  if (options.expectedRunId !== undefined) {
    assert.equal(
      manifest.runId,
      options.expectedRunId,
      `Bundle ${manifest.family} runId differs from current workflow run`,
    );
  }
  if (options.expectedRunAttempt !== undefined) {
    assert.equal(
      manifest.runAttempt,
      options.expectedRunAttempt,
      `Bundle ${manifest.family} runAttempt differs from current workflow attempt`,
    );
  }
  if (options.expectedSourceCommit !== undefined) {
    assert.equal(
      manifest.sourceCommit,
      options.expectedSourceCommit,
      `Bundle ${manifest.family} sourceCommit differs from checked-out SHA`,
    );
  }
}

function verifyGates(manifest: FamilyBundleManifest): void {
  assert.ok(
    manifest.gates.length > 0 && manifest.gates.every((gate) => gate.passed),
    `Family bundle ${manifest.family} has failing or missing gate evidence`,
  );
  const seen = new Set<string>();
  for (const gate of manifest.gates) {
    assert.ok(!seen.has(gate.name), `Duplicate gate evidence entry: ${gate.name}`);
    seen.add(gate.name);
  }
  const expectedGates = requiredGatesForFamily(manifest.family, manifest.qualificationMode);
  const actualNames = manifest.gates.map((gate) => gate.name).toSorted();
  const expectedNames = Array.from(expectedGates);
  expectedNames.sort();
  assert.deepEqual(
    actualNames,
    expectedNames,
    `Family bundle ${manifest.family} gates do not match required gate set`,
  );
}

function verifySpdxUpstreamComponents(
  components: readonly {
    readonly role?: unknown;
    readonly name?: unknown;
    readonly version?: unknown;
    readonly declaredSpdx?: unknown;
  }[],
  expectedFamily: KnownFamily,
  repoRoot: string,
): void {
  const expectedUpstreams = deriveUpstreamsFromSourceLock(repoRoot, expectedFamily);
  const actualUpstreams = components.filter(
    (component) => component.role === SPDX_COMPONENT_ROLE.UPSTREAM,
  );
  assert.equal(
    actualUpstreams.length,
    expectedUpstreams.length,
    `SPDX upstream component count (${actualUpstreams.length}) !== locked (${expectedUpstreams.length}) for ${expectedFamily}`,
  );
  for (const expected of expectedUpstreams) {
    const match = actualUpstreams.find(
      (component) => component.name === expected.name && component.version === expected.version,
    );
    assert.ok(
      match,
      `SPDX closure missing locked upstream component ${expected.name}@${expected.version} for ${expectedFamily}`,
    );
    const expectedDeclared = normalizeUpstreamLicenseLabel(expected.declaredSpdx);
    assert.equal(
      match.declaredSpdx,
      expectedDeclared,
      `SPDX declaredSpdx mismatch for ${expected.name}@${expected.version}`,
    );
  }
}

function verifySpdxClosureBindings(
  spdxBytes: Buffer,
  expectedFamily: KnownFamily,
  publicByName: ReadonlyMap<string, FamilyBundlePublicFile>,
  repoRoot: string,
): void {
  const parsed = parseStrictJson(spdxBytes.toString("utf8"));
  assert.ok(
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed),
    `Family bundle ${expectedFamily} SPDX closure must be a JSON object`,
  );
  const spdx = parsed as {
    readonly schema?: unknown;
    readonly components?: readonly {
      readonly role?: unknown;
      readonly name?: unknown;
      readonly version?: unknown;
      readonly declaredSpdx?: unknown;
    }[];
    readonly artifacts?: readonly {
      readonly path?: unknown;
      readonly bytes?: unknown;
      readonly sha256?: unknown;
    }[];
  };
  assert.equal(
    spdx.schema,
    SPDX_CLOSURE_SCHEMA,
    `Family bundle ${expectedFamily} SPDX closure schema mismatch`,
  );
  assert.ok(Array.isArray(spdx.components), `SPDX closure missing components array`);
  const packageComponent = spdx.components.find(
    (component) => component.role === SPDX_COMPONENT_ROLE.PACKAGE,
  );
  assert.equal(
    packageComponent?.name,
    expectedFamily,
    `Family bundle ${expectedFamily} SPDX package component mismatch`,
  );
  verifySpdxUpstreamComponents(spdx.components, expectedFamily, repoRoot);
  const hasWasm = Array.from(publicByName.keys()).some((filename) => filename.endsWith(".wasm"));
  if (hasWasm) {
    const libcComponent = spdx.components.find(
      (component) => component.role === SPDX_COMPONENT_ROLE.WASI_LIBC,
    );
    assert.ok(libcComponent, `Family bundle ${expectedFamily} SPDX closure missing wasi-libc`);
  }

  assert.ok(Array.isArray(spdx.artifacts), `SPDX closure missing artifacts array`);
  assert.equal(
    spdx.artifacts.length,
    publicByName.size,
    `SPDX closure artifact count (${spdx.artifacts.length}) !== publicFiles (${publicByName.size})`,
  );
  const seenSpdx = new Set<string>();
  for (const artifact of spdx.artifacts) {
    const filename = assertNonEmptyString(artifact.path, "spdx.artifacts[].path");
    assert.ok(!seenSpdx.has(filename), `Duplicate SPDX artifact entry: ${filename}`);
    seenSpdx.add(filename);
    const record = publicByName.get(filename);
    assert.ok(record, `SPDX artifact ${filename} missing from manifest publicFiles`);
    assert.equal(artifact.bytes, record.bytes, `SPDX bytes mismatch for ${filename}`);
    assert.equal(artifact.sha256, record.sha256, `SPDX sha256 mismatch for ${filename}`);
  }
}

function verifyPublicFiles(
  publicDir: string,
  manifest: FamilyBundleManifest,
): Map<string, FamilyBundlePublicFile> {
  assertNoSymlinkPath(publicDir);
  assert.ok(existsSync(publicDir) && lstatSync(publicDir).isDirectory(), "Missing bundle public/");
  const actualPublicNames = readdirSync(publicDir).toSorted();
  const declaredPublicNames = manifest.publicFiles.map((entry) => entry.filename).toSorted();
  assert.deepEqual(
    actualPublicNames,
    declaredPublicNames,
    `Family bundle ${manifest.family} public/ files differ from manifest`,
  );
  const publicByName = new Map<string, FamilyBundlePublicFile>();
  const seenLogicalPaths = new Set<string>();
  for (const record of manifest.publicFiles) {
    assert.equal(basename(record.filename), record.filename, `Unsafe filename: ${record.filename}`);
    assert.ok(!publicByName.has(record.filename), `Duplicate public filename: ${record.filename}`);
    assert.ok(
      !seenLogicalPaths.has(record.logicalPath),
      `Duplicate logicalPath: ${record.logicalPath}`,
    );
    seenLogicalPaths.add(record.logicalPath);
    const expectedMediaType = expectedMediaTypeForFilename(record.filename);
    assert.ok(expectedMediaType, `Disallowed public release filename: ${record.filename}`);
    assert.equal(record.mediaType, expectedMediaType, `Media type mismatch for ${record.filename}`);
    const bytes = assertRegularNonEmptyFile(
      join(publicDir, record.filename),
      `${manifest.family} public/${record.filename}`,
    );
    assert.equal(bytes.byteLength, record.bytes, `Byte length mismatch for ${record.filename}`);
    assert.equal(sha256Hex(bytes), record.sha256, `SHA-256 mismatch for ${record.filename}`);
    publicByName.set(record.filename, record);
  }
  return publicByName;
}

function verifyUniqueInstallPaths(programs: readonly FamilyBundleProgramRecord[]): void {
  const seenInstallPaths = new Set<string>();
  for (const program of programs) {
    assert.ok(
      !seenInstallPaths.has(program.path),
      `Duplicate install path across family: ${program.path}`,
    );
    seenInstallPaths.add(program.path);
    for (const alias of program.aliases) {
      assert.ok(!seenInstallPaths.has(alias), `Duplicate install alias across family: ${alias}`);
      seenInstallPaths.add(alias);
    }
  }
}

function verifyProgramAgainstInventory(
  program: FamilyBundleProgramRecord,
  inventoryById: ReadonlyMap<string, PackageInventoryProgram>,
  allowedTargets: ReadonlySet<string>,
): void {
  assert.ok(
    allowedTargets.has(program.target),
    `Program ${program.id} target ${program.target} is not allowed for this family`,
  );
  if (program.id === BTOP_PROGRAM_ID) assertBtopCommand(program);
  if (program.id === BLENDER_PROGRAM_ID) assertBlenderCommand(program);
  const checkedIn = inventoryById.get(program.id);
  assert.ok(
    checkedIn,
    `Checked-in package-artifacts.json is missing program entry for "${program.id}"`,
  );
  assert.equal(
    program.target,
    checkedIn.target,
    `Program ${program.id} target differs from checked-in inventory`,
  );
  assert.equal(
    program.path,
    checkedIn.path,
    `Program ${program.id} path differs from checked-in inventory`,
  );
  assert.deepEqual(
    program.aliases,
    checkedIn.aliases,
    `Program ${program.id} aliases differ from checked-in inventory`,
  );
}

function verifyProgramEntries(
  publicDir: string,
  manifest: FamilyBundleManifest,
  publicByName: ReadonlyMap<string, FamilyBundlePublicFile>,
  repoRoot: string,
): void {
  const family = manifest.family;
  const files = Array.from(publicByName.keys());
  files.sort();
  const admitted = admitProgramArtifacts(publicDir, {
    family,
    files,
    recipeRoot: join(repoRoot, "packages", manifest.family),
    requireCompanions: true,
    requireWasiLibcNotice: true,
  });
  assert.deepEqual(
    manifest.payloads,
    admitted.payloads.map(({ path: _path, ...payload }) => payload),
    `Bundle ${manifest.family} manifest.payloads disagree with the admitted payload archives`,
  );
  const actualIds = manifest.programs.map((program) => program.id).toSorted();
  const expectedIds = Array.from(RELEASE_PROGRAMS[manifest.family]);
  expectedIds.sort();
  assert.deepEqual(actualIds, expectedIds, `Bundle ${manifest.family} program IDs mismatch`);

  verifyUniqueInstallPaths(manifest.programs);

  const inventoryPath = join(repoRoot, "packages", manifest.family, "package-artifacts.json");
  const inventoryById = new Map<string, PackageInventoryProgram>();
  assert.ok(
    existsSync(inventoryPath),
    `Missing required checked-in inventory for family ${manifest.family}: ${inventoryPath}`,
  );
  const inventory = readFamilyInventory(repoRoot, manifest.family);
  for (const entry of inventory.programs) inventoryById.set(entry.id, entry);
  const allowedTargets = new Set<string>(requiredTargetsForFamily(manifest.family));
  const admittedById = new Map(admitted.programs.map((entry) => [entry.id, entry]));

  for (const program of manifest.programs) {
    verifyProgramAgainstInventory(program, inventoryById, allowedTargets);
    const admittedEntry = admittedById.get(program.id);
    assert.ok(admittedEntry, `Missing admitted entry for ${program.id}`);

    const expected = releaseWasmFile(basename(admittedEntry.wasmPath));
    const expectedCopies = admittedEntry.copies.map((file) =>
      releaseWasmFile(basename(file.wasmPath)),
    );
    const expectedDerivation = basename(admittedEntry.derivationPath);
    const expectedSymbols = admittedEntry.symbolsPath
      ? basename(admittedEntry.symbolsPath)
      : undefined;

    assert.equal(program.wasm, expected.wasm, `Program ${program.id} wasm reference mismatch`);
    assert.equal(program.gzip, expected.gzip, `Program ${program.id} gzip reference mismatch`);
    assert.equal(
      program.brotli,
      expected.brotli,
      `Program ${program.id} brotli reference mismatch`,
    );
    assert.equal(
      program.derivation,
      expectedDerivation,
      `Program ${program.id} derivation reference mismatch`,
    );
    assert.equal(program.symbols, expectedSymbols, `Symbols record mismatch for ${program.id}`);
    assert.deepEqual(
      program.copies,
      expectedCopies,
      `Program ${program.id} copies differ from its derivation`,
    );
    for (const file of [expected].concat(expectedCopies)) {
      assert.ok(publicByName.has(file.wasm), `Missing wasm ${file.wasm} in public/`);
      assert.ok(publicByName.has(file.gzip), `Missing gzip ${file.gzip} in public/`);
      assert.ok(publicByName.has(file.brotli), `Missing brotli ${file.brotli} in public/`);
    }
    assert.ok(
      publicByName.has(program.derivation),
      `Missing derivation ${program.derivation} in public/`,
    );
    if (program.symbols !== undefined) {
      assert.ok(publicByName.has(program.symbols), `Missing symbols ${program.symbols} in public/`);
    }
    assert.deepEqual(
      program.prepared,
      admittedEntry.prepared,
      `Prepared receipt mismatch for ${program.id}`,
    );
  }
}

function visitBundleDirectoryEntry(
  current: string,
  entry: {
    readonly isSymbolicLink: () => boolean;
    readonly isDirectory: () => boolean;
    readonly isFile: () => boolean;
    readonly name: string;
  },
  stack: string[],
  collected: string[],
): void {
  assert.ok(!entry.isSymbolicLink(), `Bundle contains symlink: ${current}/${entry.name}`);
  const rel = `${current}/${entry.name}`;
  if (entry.isDirectory()) {
    stack.push(rel);
    return;
  }
  assert.ok(entry.isFile(), `Bundle contains non-regular file: ${rel}`);
  collected.push(rel);
}

export function collectBundleSubtreeFiles(bundleDir: string, subdir: string): string[] {
  const root = join(bundleDir, subdir);
  if (!existsSync(root)) return [];
  const collected: string[] = [];
  const stack: string[] = [subdir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const absCurrent = join(bundleDir, current);
    assertNoSymlinkPath(absCurrent);
    for (const entry of readdirSync(absCurrent, { withFileTypes: true })) {
      visitBundleDirectoryEntry(current, entry, stack, collected);
    }
  }
  return collected.toSorted();
}

function assertColdRequiredEvidenceInventory(
  repoRoot: string,
  manifest: FamilyBundleManifest,
  expectedByPath: ReadonlyMap<string, FamilyBundleEvidenceFile>,
): void {
  assert.ok(
    manifest.inputDigest,
    `Cold bundle ${manifest.family} missing required manifest.inputDigest`,
  );
  const measuredInputDigest = computeFamilyInputDigest(
    repoRoot,
    manifest.family,
    manifest.sourceCommit,
  );
  assert.equal(
    manifest.inputDigest,
    measuredInputDigest,
    `Cold bundle ${manifest.family} inputDigest disagrees with tagged build inputs`,
  );
  for (const requiredPath of requiredColdEvidencePathsForFamily(manifest.family)) {
    assert.ok(
      expectedByPath.has(requiredPath),
      `Cold bundle ${manifest.family} omits required evidence file: ${requiredPath}`,
    );
  }
  const sourcePattern = new RegExp(`^sources/${manifest.family}-source-[0-9a-f]{64}\\.tar\\.gz$`);
  const sourceMatches = Array.from(expectedByPath.keys()).filter((rel) => sourcePattern.test(rel));
  assert.equal(
    sourceMatches.length,
    1,
    `Cold bundle ${manifest.family} must declare exactly 1 corresponding-source archive under sources/, found ${sourceMatches.length}`,
  );
}

function verifyBundleEvidenceInventory(
  repoRoot: string,
  bundleDir: string,
  manifest: FamilyBundleManifest,
  requireColdBuild: boolean,
): void {
  for (const entry of readdirSync(bundleDir, { withFileTypes: true })) {
    assert.ok(!entry.isSymbolicLink(), `Bundle root contains symlink: ${entry.name}`);
    assert.ok(
      entry.isDirectory() && ALLOWED_TOP_LEVEL_DIRS.has(entry.name),
      `Unexpected bundle root entry for ${manifest.family}: ${entry.name}`,
    );
  }
  const helpers = browserHelpers(manifest.family);
  if (!manifest.evidenceFiles) {
    assert.ok(
      !requireColdBuild && helpers.length === 0,
      `Bundle ${manifest.family} missing required manifest.evidenceFiles inventory`,
    );
    return;
  }
  const actualPaths = collectBundleSubtreeFiles(bundleDir, "evidence")
    .filter((rel) => rel !== "evidence/manifest.json")
    .concat(collectBundleSubtreeFiles(bundleDir, "sources"))
    .toSorted();
  const expectedByPath = new Map<string, FamilyBundleEvidenceFile>();
  for (const entry of manifest.evidenceFiles) {
    assert.ok(
      !expectedByPath.has(entry.path),
      `Duplicate manifest.evidenceFiles entry for ${manifest.family}: ${entry.path}`,
    );
    expectedByPath.set(entry.path, entry);
  }
  for (const { evidence } of helpers) {
    assert.ok(expectedByPath.has(evidence), `Missing required browser helper: ${evidence}`);
  }
  if (requireColdBuild) {
    assertColdRequiredEvidenceInventory(repoRoot, manifest, expectedByPath);
  }
  const expectedPaths = Array.from(expectedByPath.keys());
  expectedPaths.sort();
  assert.deepEqual(
    actualPaths,
    expectedPaths,
    `Bundle ${manifest.family} evidence/sources inventory disagrees with manifest.evidenceFiles`,
  );
  for (const relPath of expectedPaths) {
    const expected = expectedByPath.get(relPath)!;
    const bytes = assertRegularNonEmptyFile(join(bundleDir, relPath), `Bundle evidence ${relPath}`);
    assert.equal(bytes.byteLength, expected.bytes, `Evidence size mismatch: ${relPath}`);
    assert.equal(sha256Hex(bytes), expected.sha256, `Evidence sha256 mismatch: ${relPath}`);
  }
}

export function verifyFamilyBundleDirectory(
  bundleDirectory: string,
  expectedFamily: KnownFamily,
  options: VerifyFamilyBundleOptions | string = {},
): VerifiedFamilyBundle {
  const normalizedOptions: VerifyFamilyBundleOptions =
    typeof options === "string" ? { expectedSdkLockSha256: options } : options;
  const repoRoot = resolve(normalizedOptions.repoRoot ?? DEFAULT_REPO_ROOT);
  const bundleDir = resolve(bundleDirectory);
  assertNoSymlinkPath(bundleDir);
  const manifestPath = join(bundleDir, "evidence", "manifest.json");
  const manifestBytes = assertRegularNonEmptyFile(manifestPath, "Family bundle manifest");
  const manifest = parseBundleManifest(manifestBytes.toString("utf8"), expectedFamily);
  verifyExpectedBindings(manifest, normalizedOptions);
  verifyGates(manifest);

  const spdxPath = join(bundleDir, "evidence", "spdx.json");
  const spdxBytes = assertRegularNonEmptyFile(spdxPath, "Family bundle SPDX closure");
  assert.equal(
    sha256Hex(spdxBytes),
    manifest.spdxSha256,
    `Family bundle ${expectedFamily} SPDX closure sha256 mismatch`,
  );

  const publicDir = join(bundleDir, "public");
  const publicByName = verifyPublicFiles(publicDir, manifest);
  verifySpdxClosureBindings(spdxBytes, expectedFamily, publicByName, repoRoot);
  verifyProgramEntries(publicDir, manifest, publicByName, repoRoot);
  verifyBundleEvidenceInventory(
    repoRoot,
    bundleDir,
    manifest,
    normalizedOptions.requireColdBuild === true,
  );

  return {
    bundleDir,
    publicDir,
    manifest,
    manifestSha256: sha256Hex(manifestBytes),
  };
}
