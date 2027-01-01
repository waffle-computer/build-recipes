import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  assertNoRetiredRuntimeFsImports,
  stripWasmNames,
  validatePreparedProgram,
} from "@waffle-os/runtime/tooling";
import { assertNoBuildPaths } from "./offline/build-paths.ts";
import { verifyBlenderResourcesArchive } from "./payloads/blender.ts";
import { verifyConfigArchive } from "./payloads/stock-config.ts";
import { describePayloadArchive } from "./payloads/archive.ts";
import { wasiLibcNoticePaths } from "./notices/library-notices.ts";
import { noticeFile, wasmFile } from "./program-notices.ts";
import {
  PYTHON_PRODUCER_FILENAME,
  PYTHON_REQUIRED_ASSETS,
  PYTHON_RETIRED_PAYLOAD_PATTERN,
  verifyPythonProducerReceipt,
} from "./payloads/python-descriptor.ts";
import {
  GIT_PROGRAM_ID,
  assertPreparedProfile,
  FAMILY,
  isConfigFamily,
  STOCK_CONFIGS,
  FAMILY_PAYLOADS,
  isProgramCopiesFile,
  PAYLOAD_ARCHIVE_EXTENSION,
  payloadFilename,
  PROGRAM_COPIES_SUFFIXES,
  RELEASE_FAMILIES,
  RELEASE_PROGRAMS,
  REQUIRED_SYMBOL_PROGRAM_IDS,
  SUPERVISED_THREAD_NO_FORK_PROGRAM_IDS,
  type KnownFamily,
  type ReleasePayload,
} from "./release-schema.ts";
import { assertNoSymlinkPath } from "./runtime-bootstrap.ts";
import {
  verifyAdmittedScriptTemplates,
  type EmbeddedLicenseMarker,
  type VerifiedScriptTemplate,
} from "./script-templates.ts";

export type PreparedReceipt = ReturnType<typeof validatePreparedProgram>["receipt"];

const WASI_THREAD_START = "wasi_thread_start";
const GIT_CONTINUATION_REQUIRED_EXPORTS = [
  WASI_THREAD_START,
  "__wafflify_rewind",
  "__wafflify_rewind_thread",
] as const;
const WASM_FUNCTION_KIND = "function";
const WASI_THREAD_SPAWN_IMPORT = {
  module: "wasi",
  name: "thread-spawn",
  kind: WASM_FUNCTION_KIND,
} as const;
const SYMBOL_FILE_PATTERN = /-symbols\.[^/]*$/;
const DERIVATION_FILE_PATTERN = /-program\.json$/;
const WASM_COMPANION_PATTERN = /\.wasm\.(?:gz|br)$/;
const PREPARED_TS_PATTERN = /-(?:prepared|symbols)\.ts$/;
const ALLOWED_ARTIFACT_BASENAME_PATTERNS = [
  /^[a-z0-9][a-z0-9._+-]*\.wasm(?:\.(?:gz|br))?$/,
  /^[a-z0-9][a-z0-9._+-]*-program\.json$/,
  /^[a-z0-9][a-z0-9._+-]*-symbols\.json(?:\.(?:gz|br))?$/,
  /^python-build\.json$/,
  /^[a-z0-9-]+\.tgz$/,
  /^(?:THIRD_PARTY_NOTICES|[a-z0-9-]+-NOTICES|[a-z0-9.]+\.NOTICES)\.txt$/,
  /^[a-z0-9-]+-license-[A-Za-z0-9._+-]+\.txt$/,
  /^LICENSE(?:\.[A-Za-z0-9._+-]+)?$/,
  /^[a-z0-9-]+-(?:spdx|evidence)\.json$/,
  /^[a-z0-9-]+\.(?:sizes|source)\.json$/,
] as const;

const COMPANION_DECODERS = [
  [".gz", gunzipSync],
  [".br", brotliDecompressSync],
] as const;

export interface AdmittedCompanion {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** A file of the copies of functions that a process goes on in after `fork`. */
export interface AdmittedProgramCopies extends AdmittedFileDigest {
  readonly wasmPath: string;
  readonly companions: readonly AdmittedCompanion[];
}

export interface AdmittedProgramEntry {
  readonly id: string;
  readonly wasmPath: string;
  readonly derivationPath: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly prepared: PreparedReceipt;
  readonly symbolsPath?: string;
  readonly companions: readonly AdmittedCompanion[];
  /** The usual copies first, as the derivation names them. */
  readonly copies: readonly AdmittedProgramCopies[];
}

export interface AdmitProgramArtifactsOptions {
  readonly family: KnownFamily;
  readonly requireCompanions?: boolean;
  readonly files?: readonly string[];
  readonly expectedProgramIds?: readonly string[];
  readonly requireWasiLibcNotice?: boolean;
  readonly recipeRoot?: string;
  readonly visitedRoots?: Set<string>;
}

export interface AdmittedPayload extends ReleasePayload {
  readonly path: string;
}

export interface AdmittedFileDigest {
  readonly bytes: number;
  readonly sha256: string;
}

export interface AdmittedFamilyResult {
  readonly files: readonly string[];
  readonly fileDigests: ReadonlyMap<string, AdmittedFileDigest>;
  readonly programs: readonly AdmittedProgramEntry[];
  readonly boundSymbols: ReadonlySet<string>;
  readonly payloads: readonly AdmittedPayload[];
  readonly wasiLibcNotices: readonly string[];
  readonly scriptTemplates: readonly VerifiedScriptTemplate[];
  readonly embeddedLicenseMarkers: readonly EmbeddedLicenseMarker[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function assertCanonicalLogicalPath(relPath: string): void {
  assert.ok(
    relPath.length > 0 &&
      !relPath.startsWith("/") &&
      !relPath.startsWith("./") &&
      !relPath.includes("\\") &&
      !relPath.includes("\0"),
    `Non-canonical logical artifact path: "${relPath}"`,
  );
  for (const segment of relPath.split("/")) {
    assert.ok(
      segment.length > 0 && segment !== "." && segment !== "..",
      `Non-canonical logical path segment in "${relPath}"`,
    );
  }
}

function assertAllowedArtifactRole(relPath: string): void {
  assert.ok(!PYTHON_RETIRED_PAYLOAD_PATTERN.test(relPath), `Retired Python payload: ${relPath}`);
  assert.ok(
    !PREPARED_TS_PATTERN.test(relPath),
    `Generated TypeScript reference must not be admitted in raw-object releases: ${relPath}`,
  );
  if (relPath.startsWith("licenses/") && /^[A-Za-z0-9._+-]+\.txt$/.test(basename(relPath))) {
    return;
  }
  const base = basename(relPath);
  const allowed = ALLOWED_ARTIFACT_BASENAME_PATTERNS.some((pattern) => pattern.test(base));
  assert.ok(allowed, `Disallowed artifact role in raw-object inventory: "${relPath}"`);
}

function confinedPath(root: string, relPath: string): string {
  assertCanonicalLogicalPath(relPath);
  const resolvedRoot = resolve(root);
  const fullPath = resolve(resolvedRoot, relPath);
  assert.ok(fullPath.startsWith(resolvedRoot + sep), `Nonlocal package asset: ${relPath}`);
  assertNoSymlinkPath(fullPath, resolvedRoot);
  return fullPath;
}

function readRequiredRegularFile(root: string, relPath: string): Buffer {
  const fullPath = confinedPath(root, relPath);
  const stat = lstatSync(fullPath);
  assert.ok(stat.isFile(), `Package asset must be a regular file: ${relPath}`);
  const bytes = readFileSync(fullPath);
  assert.ok(bytes.byteLength > 0, `Empty package asset: ${relPath}`);
  return bytes;
}

function readOptionalRegularFile(root: string, relPath: string): Buffer | undefined {
  const fullPath = confinedPath(root, relPath);
  if (!existsSync(fullPath)) return undefined;
  const stat = lstatSync(fullPath);
  assert.ok(stat.isFile(), `Program companion must be a regular file: ${relPath}`);
  const bytes = readFileSync(fullPath);
  assert.ok(bytes.byteLength > 0, `Empty program companion: ${relPath}`);
  return bytes;
}

function admitProgramCompanions(
  root: string,
  relPath: string,
  raw: Buffer,
  requireCompanions: boolean,
): AdmittedCompanion[] {
  const admitted: AdmittedCompanion[] = [];
  for (const [suffix, decode] of COMPANION_DECODERS) {
    const companionPath = `${relPath}${suffix}`;
    const encoded = readOptionalRegularFile(root, companionPath);
    if (!encoded) {
      assert.ok(!requireCompanions, `Missing required program companion: ${companionPath}`);
      continue;
    }
    const decoded = decode(encoded, { maxOutputLength: raw.byteLength });
    assert.ok(decoded.equals(raw), `Program companion differs from final bytes: ${companionPath}`);
    admitted.push({
      path: companionPath,
      bytes: encoded.byteLength,
      sha256: sha256Hex(encoded),
    });
  }
  return admitted;
}

const PACKAGE_ROOT_METADATA_FILES = new Set([
  "package-artifacts.json",
  "package.json",
  "sources.lock.json",
  "build-recipe.json",
  "tsconfig.json",
  "README.md",
]);
const PACKAGE_ROOT_SOURCE_DIRS = new Set([
  "scripts",
  "tests",
  "patches",
  "provenance",
  "docs",
  "src",
  ".build",
]);

function collectImpliedDirectories(paths: readonly string[]): Set<string> {
  const dirs = new Set<string>();
  for (const relPath of paths) {
    let current = dirname(relPath);
    while (current !== "." && current !== "") {
      dirs.add(current);
      current = dirname(current);
    }
  }
  return dirs;
}

function assertStagedEntryClean(
  logical: string,
  admittedSet: ReadonlySet<string>,
  boundSymbols: ReadonlySet<string>,
  undeclared: string[],
): void {
  assert.ok(!PYTHON_RETIRED_PAYLOAD_PATTERN.test(logical), `Retired Python payload: ${logical}`);
  assert.ok(
    !PREPARED_TS_PATTERN.test(logical),
    `Generated TypeScript reference present on disk: ${logical}`,
  );
  assert.ok(
    !SYMBOL_FILE_PATTERN.test(logical) || boundSymbols.has(logical),
    `Program symbols are not declared: ${logical}`,
  );
  if (!admittedSet.has(logical)) undeclared.push(logical);
}

function isAllowedRootPackageEntry(
  name: string,
  isDirectory: boolean,
  hasRootWasm: boolean,
  usedManifestFile: boolean,
): boolean {
  if (hasRootWasm) return !isDirectory && usedManifestFile && name === "package-artifacts.json";
  return isDirectory ? PACKAGE_ROOT_SOURCE_DIRS.has(name) : PACKAGE_ROOT_METADATA_FILES.has(name);
}

function scanStagedDirectory(
  root: string,
  directory: string,
  context: {
    readonly admittedSet: ReadonlySet<string>;
    readonly impliedDirs: ReadonlySet<string>;
    readonly boundSymbols: ReadonlySet<string>;
    readonly hasRootWasm: boolean;
    readonly usedManifestFile: boolean;
    readonly undeclared: string[];
  },
): void {
  const dirPath = directory === "." ? resolve(root) : confinedPath(root, directory);
  if (!existsSync(dirPath)) return;
  const prefix = directory === "." ? "" : `${directory}/`;
  for (const dirent of readdirSync(dirPath, { withFileTypes: true })) {
    const logical = `${prefix}${dirent.name}`;
    if (dirent.isDirectory() && context.impliedDirs.has(logical)) continue;
    if (
      directory === "." &&
      isAllowedRootPackageEntry(
        dirent.name,
        dirent.isDirectory(),
        context.hasRootWasm,
        context.usedManifestFile,
      )
    ) {
      continue;
    }
    if (dirent.isDirectory()) {
      context.undeclared.push(logical);
      continue;
    }
    assertStagedEntryClean(logical, context.admittedSet, context.boundSymbols, context.undeclared);
  }
}

function assertStagedDirectoriesClean(
  root: string,
  declaredFiles: readonly string[],
  allAdmittedFiles: readonly string[],
  boundSymbols: ReadonlySet<string>,
  usedManifestFile: boolean,
): void {
  const context = {
    admittedSet: new Set(allAdmittedFiles),
    impliedDirs: collectImpliedDirectories(allAdmittedFiles),
    boundSymbols,
    hasRootWasm: declaredFiles.some((entry) => entry.endsWith(".wasm") && dirname(entry) === "."),
    usedManifestFile,
    undeclared: [] as string[],
  };
  const directories = new Set(declaredFiles.map(dirname).concat(Array.from(context.impliedDirs)));
  for (const directory of directories) scanStagedDirectory(root, directory, context);
  assert.equal(
    context.undeclared.length,
    0,
    `Undeclared files in staged output directory: ${context.undeclared.toSorted().join(" ")}`,
  );
}

function assertAllProgramSidecarsBound(
  family: KnownFamily,
  candidates: readonly string[],
  boundArtifacts: ReadonlySet<string>,
  boundSymbols: ReadonlySet<string>,
): void {
  const entries = Array.from(new Set(candidates));
  entries.sort();
  for (const entry of entries) {
    assert.ok(
      !SYMBOL_FILE_PATTERN.test(entry) || boundSymbols.has(entry),
      `Program symbols are not declared: ${entry}`,
    );
    assert.ok(
      !DERIVATION_FILE_PATTERN.test(entry) || boundArtifacts.has(entry),
      `Orphan program derivation is not bound to an admitted program: ${entry}`,
    );
    assert.ok(
      !WASM_COMPANION_PATTERN.test(entry) || boundArtifacts.has(entry),
      `Orphan program companion is not bound to an admitted program: ${entry}`,
    );
    assert.ok(
      !isProgramCopiesFile(entry) || boundArtifacts.has(entry),
      `Orphan file of copies is not bound to an admitted program: ${entry}`,
    );
    assert.ok(
      family === FAMILY.PYTHON || basename(entry) !== PYTHON_PRODUCER_FILENAME,
      `Python-only asset declared under non-python family "${family}": ${entry}`,
    );
  }
}

function parseReleaseFamily(name: string): KnownFamily {
  assert.ok(
    (RELEASE_FAMILIES as readonly string[]).includes(name),
    `Unknown release family in admission dependency: "${name}"`,
  );
  return name as KnownFamily;
}

function admitPythonProducer(root: string, files: readonly string[]): Buffer {
  const pythonWasmEntry = files.find((entry) => basename(entry) === "python.wasm");
  assert.ok(pythonWasmEntry, "Python family must declare python.wasm");
  const assetDir = dirname(pythonWasmEntry);
  const prefix = assetDir === "." ? "" : `${assetDir}/`;
  const diskDir = assetDir === "." ? resolve(root) : confinedPath(root, assetDir);
  for (const diskEntry of readdirSync(diskDir)) {
    const rel = `${prefix}${diskEntry}`;
    assert.ok(!PYTHON_RETIRED_PAYLOAD_PATTERN.test(rel), `Retired Python payload: ${rel}`);
  }
  for (const required of PYTHON_REQUIRED_ASSETS) {
    const expectedPath = `${prefix}${required}`;
    assert.ok(files.includes(expectedPath), `Missing declared Python asset: ${expectedPath}`);
  }
  const producerBytes = readRequiredRegularFile(root, `${prefix}${PYTHON_PRODUCER_FILENAME}`);
  verifyPythonProducerReceipt(diskDir, producerBytes);
  return producerBytes;
}

function describeFamilyPayloadArchive(
  family: KnownFamily,
  recipeRoot: string,
  bytes: Buffer,
  path: string,
) {
  if (isConfigFamily(family)) {
    return verifyConfigArchive(
      family,
      bytes,
      readRequiredRegularFile(recipeRoot, STOCK_CONFIGS[family].source),
      path,
    );
  }
  if (family === FAMILY.BLENDER) {
    const repoRoot = existsSync(resolve(recipeRoot, "sources.lock.json"))
      ? resolve(recipeRoot, "../..")
      : undefined;
    return verifyBlenderResourcesArchive(bytes, path, repoRoot ? { repoRoot } : {});
  }
  return describePayloadArchive(bytes, path);
}

function admitFamilyPayloads(
  root: string,
  recipeRoot: string,
  family: KnownFamily,
  files: readonly string[],
): {
  readonly payloads: readonly AdmittedPayload[];
  readonly members: Map<string, ReadonlyMap<string, Uint8Array>>;
} {
  const archives = files.filter((entry) => entry.endsWith(PAYLOAD_ARCHIVE_EXTENSION));
  const declared = new Set(
    FAMILY_PAYLOADS[family].map((spec) => payloadFilename(family, spec.name)),
  );
  for (const archive of archives) {
    assert.ok(
      declared.has(basename(archive)),
      `Payload archive is not declared for family "${family}": ${archive}`,
    );
  }
  const members = new Map<string, ReadonlyMap<string, Uint8Array>>();
  const payloads = FAMILY_PAYLOADS[family].map((spec) => {
    const filename = payloadFilename(family, spec.name);
    const matches = archives.filter((entry) => basename(entry) === filename);
    assert.equal(matches.length, 1, `Family "${family}" must declare exactly one ${filename}`);
    const path = matches[0]!;
    const bytes = readRequiredRegularFile(root, path);
    const described = describeFamilyPayloadArchive(family, recipeRoot, bytes, path);
    members.set(path, described.files);
    return { ...spec, filename, path, descriptor: described.descriptor };
  });
  return { payloads, members };
}

function assertThreadEntrypoints(programId: string, module: WebAssembly.Module): void {
  const functions = new Set(
    WebAssembly.Module.exports(module)
      .filter((entry) => entry.kind === WASM_FUNCTION_KIND)
      .map((entry) => entry.name),
  );
  const exports =
    programId === GIT_PROGRAM_ID ? GIT_CONTINUATION_REQUIRED_EXPORTS : [WASI_THREAD_START];
  for (const name of exports) {
    assert.ok(functions.has(name), `${programId} missing threaded export ${name}`);
  }
  assert.ok(
    WebAssembly.Module.imports(module).some(
      (entry) =>
        entry.module === WASI_THREAD_SPAWN_IMPORT.module &&
        entry.name === WASI_THREAD_SPAWN_IMPORT.name &&
        entry.kind === WASI_THREAD_SPAWN_IMPORT.kind,
    ),
    `${programId} missing ${WASI_THREAD_SPAWN_IMPORT.module}.${WASI_THREAD_SPAWN_IMPORT.name}`,
  );
}

/** The files of copies that the program's derivation names, with exactly the bytes it recorded. */
function admitProgramCopies(
  root: string,
  files: readonly string[],
  wasmPath: string,
  derivation: Record<string, unknown>,
  requireCompanions: boolean,
): AdmittedProgramCopies[] {
  const operation: unknown = Array.isArray(derivation.operations)
    ? derivation.operations.at(-1)
    : undefined;
  const packed = isRecord(operation) ? operation.packed : undefined;
  assert.ok(
    isRecord(packed) && Array.isArray(packed.copies),
    `Program was prepared but not packed: ${wasmPath}`,
  );
  return packed.copies.map((entry: unknown, index) => {
    assert.ok(
      isRecord(entry) && entry.suffix === PROGRAM_COPIES_SUFFIXES[index],
      `Unexpected file of copies in the derivation of ${wasmPath}`,
    );
    const copiesPath = wasmPath.replace(/\.wasm$/, PROGRAM_COPIES_SUFFIXES[index]!);
    assert.ok(files.includes(copiesPath), `Missing declared file of copies: ${copiesPath}`);
    const bytes = readRequiredRegularFile(root, copiesPath);
    const digest = { bytes: bytes.byteLength, sha256: sha256Hex(bytes) };
    assert.deepEqual(
      digest,
      { bytes: entry.bytes, sha256: entry.sha256 },
      `File of copies differs from the derivation: ${copiesPath}`,
    );
    assert.ok(WebAssembly.validate(bytes), `Invalid file of copies: ${copiesPath}`);
    assertNoBuildPaths(copiesPath, bytes);
    return {
      wasmPath: copiesPath,
      ...digest,
      companions: admitProgramCompanions(root, copiesPath, bytes, requireCompanions),
    };
  });
}

function admitSingleWasmProgram(
  root: string,
  files: readonly string[],
  wasmPath: string,
  rawBytes: Buffer,
  producerBytes: Buffer | undefined,
  requireCompanions: boolean,
  boundSymbols: Set<string>,
): AdmittedProgramEntry {
  const programId = basename(wasmPath, ".wasm");
  assert.ok(
    stripWasmNames(rawBytes) === rawBytes,
    `Program still contains a name section: ${wasmPath}`,
  );
  assertNoBuildPaths(wasmPath, rawBytes);
  const module = new WebAssembly.Module(new Uint8Array(rawBytes));
  assertNoRetiredRuntimeFsImports(wasmPath, module);
  const derivationPath = wasmPath.replace(/\.wasm$/, "-program.json");
  assert.ok(
    files.includes(derivationPath),
    `Missing declared program derivation: ${derivationPath}`,
  );
  const derivationRaw: unknown = JSON.parse(
    readRequiredRegularFile(root, derivationPath).toString("utf8"),
  );
  assert.ok(isRecord(derivationRaw), `Invalid derivation JSON: ${derivationPath}`);

  const requiresSymbols = REQUIRED_SYMBOL_PROGRAM_IDS.has(programId);
  if (requiresSymbols) {
    assert.ok(
      derivationRaw.symbols !== undefined,
      `Required symbol sidecar missing from derivation for "${programId}"`,
    );
  }

  let symbolsPath: string | undefined;
  let symbolBytes: Buffer | undefined;
  if (derivationRaw.symbols !== undefined) {
    symbolsPath = wasmPath.replace(/\.wasm$/, "-symbols.json");
    assert.ok(files.includes(symbolsPath), `Missing declared program symbols: ${symbolsPath}`);
    symbolBytes = readRequiredRegularFile(root, symbolsPath);
    boundSymbols.add(symbolsPath);
  }

  const validated = validatePreparedProgram(derivationRaw, rawBytes, producerBytes, symbolBytes);
  assertPreparedProfile(programId, validated.receipt);
  if (programId === GIT_PROGRAM_ID || SUPERVISED_THREAD_NO_FORK_PROGRAM_IDS.has(programId)) {
    assertThreadEntrypoints(programId, module);
  }
  const companions = admitProgramCompanions(root, wasmPath, rawBytes, requireCompanions);
  if (symbolsPath && symbolBytes) {
    const symbolCompanions = admitProgramCompanions(root, symbolsPath, symbolBytes, false);
    for (const companion of symbolCompanions) boundSymbols.add(companion.path);
  }
  return {
    id: programId,
    wasmPath,
    derivationPath,
    bytes: rawBytes.byteLength,
    sha256: sha256Hex(rawBytes),
    prepared: validated.receipt,
    ...(symbolsPath ? { symbolsPath } : {}),
    companions,
    copies: admitProgramCopies(root, files, wasmPath, derivationRaw, requireCompanions),
  };
}

function readRecipeFiles(root: string): {
  readonly files: readonly string[];
  readonly dependencies: readonly string[];
} {
  const recipePath = confinedPath(root, "package-artifacts.json");
  const parsed: unknown = JSON.parse(readFileSync(recipePath, "utf8"));
  assert.ok(isRecord(parsed), `Invalid package-artifacts.json in ${root}`);
  assert.ok(
    !("payloadManifest" in parsed),
    "Retired payloadManifest field in package-artifacts.json",
  );
  assert.ok(
    Array.isArray(parsed.files) && parsed.files.every((entry) => typeof entry === "string"),
    "package-artifacts.json files must be a string list",
  );
  const dependencies = parsed.dependencies ?? [];
  assert.ok(
    Array.isArray(dependencies) &&
      dependencies.every((entry) => typeof entry === "string" && /^[a-z0-9-]+$/.test(entry)),
    "package-artifacts.json dependencies must be a list of sibling package names",
  );
  return { files: Array.from(parsed.files), dependencies: Array.from(dependencies) };
}

function collectWasiLibcNotices(
  root: string,
  files: readonly string[],
  requireNotice: boolean,
): string[] {
  if (!files.some((entry) => wasmFile.test(entry))) return [];
  const notices = files
    .filter((entry) => noticeFile.test(entry))
    .map((entry) => ({
      path: entry,
      text: readRequiredRegularFile(root, entry).toString("utf8"),
    }));
  if (!requireNotice && notices.length === 0) return [];
  return wasiLibcNoticePaths(notices, `Admitted family under ${root}`);
}

export function admitProgramArtifacts(
  root: string,
  options: AdmitProgramArtifactsOptions,
): AdmittedFamilyResult {
  const family = parseReleaseFamily(options.family);
  const resolvedRoot = resolve(root);
  const visited = options.visitedRoots ?? new Set<string>();
  assert.ok(!visited.has(resolvedRoot), `Cyclic family admission dependency at ${resolvedRoot}`);
  visited.add(resolvedRoot);

  const requireCompanions = options.requireCompanions ?? false;
  const requireWasiLibcNotice = options.requireWasiLibcNotice ?? false;
  const recipe = options.files ? undefined : readRecipeFiles(resolvedRoot);
  const declaredFiles = options.files ? Array.from(options.files) : recipe!.files;
  assert.equal(
    new Set(declaredFiles).size,
    declaredFiles.length,
    `Duplicate entries in artifact list under ${resolvedRoot}`,
  );
  for (const relPath of declaredFiles) {
    assertCanonicalLogicalPath(relPath);
    assertAllowedArtifactRole(relPath);
  }

  const pythonProducer =
    family === FAMILY.PYTHON ? admitPythonProducer(resolvedRoot, declaredFiles) : undefined;
  const admittedPayloads = admitFamilyPayloads(
    resolvedRoot,
    options.recipeRoot ?? resolvedRoot,
    family,
    declaredFiles,
  );
  const { verifiedTemplates, embeddedLicenseMarkers } = verifyAdmittedScriptTemplates({
    packageRoot: resolvedRoot,
    ...(options.recipeRoot ? { recipeRoot: resolve(options.recipeRoot) } : {}),
    declaredFiles,
    family,
    ...(admittedPayloads.members.size > 0
      ? { archiveMembersByArchive: admittedPayloads.members }
      : {}),
  });

  const programs: AdmittedProgramEntry[] = [];
  const fileDigests = new Map<string, AdmittedFileDigest>();
  const boundArtifacts = new Set<string>();
  const boundSymbols = new Set<string>();
  const extraCompanions: string[] = [];
  for (const relPath of declaredFiles) {
    const rawBytes = readRequiredRegularFile(resolvedRoot, relPath);
    fileDigests.set(relPath, { bytes: rawBytes.byteLength, sha256: sha256Hex(rawBytes) });
    if (!relPath.endsWith(".wasm") || isProgramCopiesFile(relPath)) continue;
    const producer = basename(relPath) === "python.wasm" ? pythonProducer : undefined;
    const entry = admitSingleWasmProgram(
      resolvedRoot,
      declaredFiles,
      relPath,
      rawBytes,
      producer,
      requireCompanions,
      boundSymbols,
    );
    programs.push(entry);
    boundArtifacts.add(entry.wasmPath);
    boundArtifacts.add(entry.derivationPath);
    for (const file of entry.copies) boundArtifacts.add(file.wasmPath);
    for (const companion of entry.companions.concat(
      entry.copies.flatMap((file) => file.companions),
    )) {
      boundArtifacts.add(companion.path);
      fileDigests.set(companion.path, { bytes: companion.bytes, sha256: companion.sha256 });
      if (!declaredFiles.includes(companion.path)) extraCompanions.push(companion.path);
    }
  }
  assert.ok(
    programs.length > 0,
    `Admission inventory under ${resolvedRoot} declares zero programs`,
  );
  const actualIds = programs.map((program) => program.id);
  actualIds.sort();
  const canonicalIds = new Set(RELEASE_PROGRAMS[family]);
  if (options.expectedProgramIds) {
    assert.ok(
      options.expectedProgramIds.length > 0 &&
        options.expectedProgramIds.every((id) => canonicalIds.has(id)),
      `expectedProgramIds for ${family} must be a non-empty subset of canonical inventory`,
    );
  }
  const expectedIds = Array.from(options.expectedProgramIds ?? RELEASE_PROGRAMS[family]);
  expectedIds.sort();
  assert.deepEqual(
    actualIds,
    expectedIds,
    `Admitted program IDs for ${family} differ from canonical inventory`,
  );

  const allAdmittedFiles = declaredFiles.concat(extraCompanions);
  assertAllProgramSidecarsBound(family, allAdmittedFiles, boundArtifacts, boundSymbols);
  assertStagedDirectoriesClean(
    resolvedRoot,
    declaredFiles,
    allAdmittedFiles,
    boundSymbols,
    recipe !== undefined,
  );
  const wasiLibcNotices = collectWasiLibcNotices(
    resolvedRoot,
    declaredFiles,
    requireWasiLibcNotice,
  );

  for (const depName of recipe?.dependencies ?? []) {
    admitProgramArtifacts(resolve(resolvedRoot, "..", depName), {
      family: parseReleaseFamily(depName),
      requireCompanions,
      requireWasiLibcNotice,
      visitedRoots: visited,
    });
  }
  visited.delete(resolvedRoot);

  return {
    files: allAdmittedFiles,
    fileDigests,
    programs,
    boundSymbols,
    payloads: admittedPayloads.payloads,
    wasiLibcNotices,
    scriptTemplates: verifiedTemplates,
    embeddedLicenseMarkers,
  };
}
