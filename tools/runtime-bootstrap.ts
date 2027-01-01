import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { SDK_LOCK_CONSTANTS, parseWaffleSdkLockJson, type WaffleSdkLock } from "./sdk-lock.ts";

const WAFFLE_LOCK_FILE = "waffle-sdk.lock.json";
const TAR_BLOCK_BYTES = 512;
const TAR_TYPE_REGULAR = 0x30;
const TAR_TYPE_REGULAR_LEGACY = 0x00;
const TAR_TYPE_DIRECTORY = 0x35;
const TAR_TYPE_PAX_HEADER = 0x78;
const TAR_TYPE_PAX_GLOBAL = 0x67;
const TAR_TYPE_GNU_LONGNAME = 0x4c;

export type RuntimeBootstrapOptions = {
  readonly cacheDir?: string;
  readonly archiveBytes?: Uint8Array;
  readonly fetch?: typeof fetch;
  readonly skipNetwork?: boolean;
  readonly resolveToolingEntry?: (canonicalRepoRoot: string) => string;
};

export type AtomicWriteOptions = {
  readonly mode?: number;
  readonly beforeRename?: (tempPath: string, finalPath: string) => void;
};

export type VerifiedRuntimeTarball = {
  readonly lock: WaffleSdkLock;
  readonly archiveBytes: Uint8Array;
  readonly files: ReadonlyMap<string, Buffer>;
  readonly installedRoot: string;
  readonly checkoutRuntimePath: string;
  readonly toolingEntryPath: string;
};

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function readCommittedSdkLock(repoRoot: string): WaffleSdkLock {
  const lockPath = resolve(repoRoot, WAFFLE_LOCK_FILE);
  return parseWaffleSdkLockJson(readFileSync(lockPath, "utf8"));
}

function assertSinglePathNotSymlink(targetPath: string): void {
  if (!existsSync(targetPath)) return;
  if (lstatSync(targetPath).isSymbolicLink()) {
    throw new Error(`Refusing symlinked path: "${targetPath}"`);
  }
}

export function assertNoSymlinkPath(targetPath: string, stopAt?: string): void {
  const stop = stopAt ? resolve(stopAt) : undefined;
  let current = resolve(targetPath);
  while (true) {
    assertSinglePathNotSymlink(current);
    if (stop && current === stop) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export function readCacheFileSafe(cachedPath: string): Uint8Array | undefined {
  assertNoSymlinkPath(cachedPath);
  if (!existsSync(cachedPath)) return undefined;
  if (!lstatSync(cachedPath).isFile()) {
    throw new Error(`Refusing non-regular cache entry: "${cachedPath}"`);
  }
  return new Uint8Array(readFileSync(cachedPath));
}

export function readPinnedUpstreamArchive(
  archiveDir: string,
  expected: {
    readonly sha256: string;
    readonly bytes: number;
    readonly label: string;
  },
): Uint8Array {
  if (archiveDir.trim().length === 0) {
    throw new Error(
      `WAFFLE_UPSTREAM_ARCHIVE_DIR must be a non-empty directory path for ${expected.label}`,
    );
  }
  const cachedPath = resolve(archiveDir, `${expected.sha256}.archive`);
  const localBytes = readCacheFileSafe(cachedPath);
  if (localBytes === undefined) {
    throw new Error(
      `Missing pre-downloaded ${expected.label} archive in WAFFLE_UPSTREAM_ARCHIVE_DIR: "${cachedPath}"`,
    );
  }
  if (localBytes.byteLength !== expected.bytes) {
    throw new Error(
      `${expected.label} cached archive byte length mismatch: expected ${expected.bytes}, got ${localBytes.byteLength}`,
    );
  }
  const actualSha256 = sha256Hex(localBytes);
  if (actualSha256 !== expected.sha256) {
    throw new Error(
      `${expected.label} cached archive SHA-256 mismatch: expected ${expected.sha256}, got ${actualSha256}`,
    );
  }
  return localBytes;
}

export function writeCacheFileAtomic(
  cacheDir: string,
  filename: string,
  bytes: Uint8Array,
  options: AtomicWriteOptions = {},
): string {
  assertNoSymlinkPath(cacheDir);
  mkdirSync(cacheDir, { recursive: true });
  const finalPath = join(cacheDir, filename);
  assertNoSymlinkPath(finalPath);
  const tempPath = join(
    cacheDir,
    `.${filename}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    writeFileSync(tempPath, bytes, { flag: "wx", mode: options.mode ?? 0o644 });
    options.beforeRename?.(tempPath, finalPath);
    renameSync(tempPath, finalPath);
    return finalPath;
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

function isPathWithin(candidatePath: string, parentDir: string): boolean {
  const rel = relative(parentDir, candidatePath);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function assertInstalledRootWithinCheckout(installedRoot: string, nodeModulesDir: string): void {
  if (!isPathWithin(installedRoot, nodeModulesDir)) {
    throw new Error(
      `Installed runtime root "${installedRoot}" escapes checkout node_modules "${nodeModulesDir}"`,
    );
  }
  const relPosix = relative(nodeModulesDir, installedRoot).split(sep).join("/");
  const directPath = SDK_LOCK_CONSTANTS.runtimePackageName;
  if (relPosix === directPath) return;
  const bunStorePrefix = ".bun/";
  const bunStoreSuffix = `/node_modules/${SDK_LOCK_CONSTANTS.runtimePackageName}`;
  const isBunStorePath =
    relPosix.startsWith(bunStorePrefix) &&
    relPosix.endsWith(bunStoreSuffix) &&
    !relPosix.slice(bunStorePrefix.length, -bunStoreSuffix.length).includes("/");
  if (!isBunStorePath) {
    throw new Error(
      `Installed runtime root "${installedRoot}" is not a canonical checkout install under "${nodeModulesDir}"`,
    );
  }
}

function defaultResolveToolingEntry(canonicalRepoRoot: string): string {
  const specifier = `${SDK_LOCK_CONSTANTS.runtimePackageName}/tooling`;
  if (typeof Bun !== "undefined" && typeof Bun.resolveSync === "function") {
    return Bun.resolveSync(specifier, canonicalRepoRoot);
  }
  const requireFromCheckout = createRequire(join(canonicalRepoRoot, "package.json"));
  return requireFromCheckout.resolve(specifier);
}

function readTarString(header: Buffer, start: number, length: number): string {
  const slice = header.subarray(start, start + length);
  const zero = slice.indexOf(0);
  return (zero === -1 ? slice : slice.subarray(0, zero)).toString("utf8");
}

function readTarOctal(header: Buffer, start: number, length: number): number {
  const raw = readTarString(header, start, length).trim();
  if (raw.length === 0) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error(`Invalid tar octal field: "${raw}"`);
  return Number.parseInt(raw, 8);
}

function parsePaxPath(payload: Buffer): string | undefined {
  let offset = 0;
  while (offset < payload.length) {
    const space = payload.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(payload.subarray(offset, space).toString("utf8"), 10);
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > payload.length) break;
    const record = payload.subarray(space + 1, offset + length - 1).toString("utf8");
    if (record.startsWith("path=")) return record.slice("path=".length);
    offset += length;
  }
  return undefined;
}

function normalizeNpmPackageEntryPath(rawPath: string): string {
  const cleaned = rawPath.replace(/^\.\//, "");
  if (!cleaned.startsWith("package/")) {
    throw new Error(`Unexpected npm tarball entry outside package/: "${rawPath}"`);
  }
  const rel = cleaned.slice("package/".length);
  if (rel.length === 0 || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) {
    throw new Error(`Unsafe npm tarball entry path: "${rawPath}"`);
  }
  for (const segment of rel.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`Unsafe npm tarball path segment: "${rawPath}"`);
    }
  }
  return rel;
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let index = 0; index < TAR_BLOCK_BYTES; index += 1) {
    if (buf[offset + index] !== 0) return false;
  }
  return true;
}

export function extractNpmTarGzFiles(archiveBytes: Uint8Array): Map<string, Buffer> {
  const tar = gunzipSync(archiveBytes);
  if (tar.length % TAR_BLOCK_BYTES !== 0) {
    throw new Error("Truncated tar stream in runtime archive");
  }
  const files = new Map<string, Buffer>();
  let offset = 0;
  let pendingPath: string | undefined;

  while (offset + TAR_BLOCK_BYTES <= tar.length) {
    if (isZeroBlock(tar, offset)) break;
    const header = tar.subarray(offset, offset + TAR_BLOCK_BYTES);
    const size = readTarOctal(header, 124, 12);
    const typeflag = header[156] ?? 0;
    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const fullPath = pendingPath ?? (prefix ? `${prefix}/${name}` : name);
    const dataStart = offset + TAR_BLOCK_BYTES;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error(`Truncated tar entry payload for "${fullPath}"`);
    const payload = Buffer.from(tar.subarray(dataStart, dataEnd));
    offset = dataStart + Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;

    if (typeflag === TAR_TYPE_PAX_HEADER) {
      pendingPath = parsePaxPath(payload);
      continue;
    }
    if (typeflag === TAR_TYPE_GNU_LONGNAME) {
      pendingPath = payload.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    pendingPath = undefined;
    if (typeflag === TAR_TYPE_PAX_GLOBAL || typeflag === TAR_TYPE_DIRECTORY) continue;
    if (typeflag !== TAR_TYPE_REGULAR && typeflag !== TAR_TYPE_REGULAR_LEGACY) {
      throw new Error(`Unsupported tar entry type 0x${typeflag.toString(16)} for "${fullPath}"`);
    }
    const rel = normalizeNpmPackageEntryPath(fullPath);
    if (files.has(rel)) throw new Error(`Duplicate entry "${rel}" in runtime archive`);
    files.set(rel, payload);
  }
  return files;
}

function collectInstalledFiles(rootDir: string, prefix: string, out: Map<string, string>): void {
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const abs = join(rootDir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      throw new Error(`Installed runtime contains unexpected symlink: "${rel}"`);
    }
    if (entry.isDirectory()) {
      collectInstalledFiles(abs, rel, out);
      continue;
    }
    if (!entry.isFile()) {
      throw new Error(`Installed runtime contains non-regular entry: "${rel}"`);
    }
    out.set(rel, abs);
  }
}

function verifyRuntimeManifestFromTarball(
  files: ReadonlyMap<string, Buffer>,
  lock: WaffleSdkLock,
): string {
  const pkgBytes = files.get("package.json");
  if (!pkgBytes) throw new Error("Runtime tarball is missing package/package.json");
  const manifest = JSON.parse(pkgBytes.toString("utf8")) as Record<string, unknown>;
  if (manifest.name !== SDK_LOCK_CONSTANTS.runtimePackageName) {
    throw new Error(`Runtime tarball package.json name mismatch: ${String(manifest.name)}`);
  }
  if (manifest.version !== lock.runtime.version) {
    throw new Error(
      `Runtime tarball version ${String(manifest.version)} !== locked ${lock.runtime.version}`,
    );
  }
  if (manifest.gitHead !== lock.runtime.kernelCommit) {
    throw new Error(
      `Runtime tarball gitHead ${String(manifest.gitHead)} !== locked ${lock.runtime.kernelCommit}`,
    );
  }
  if (manifest.waffleHostInterface !== lock.runtime.waffleHostInterface) {
    throw new Error(
      `Runtime tarball waffleHostInterface ${String(manifest.waffleHostInterface)} !== locked ${lock.runtime.waffleHostInterface}`,
    );
  }
  const exportsMap = manifest.exports as Record<string, unknown> | undefined;
  const toolingExport = exportsMap?.["./tooling"] as Record<string, unknown> | undefined;
  const conditionKey = typeof Bun !== "undefined" ? "bun" : "node";
  const relativeEntry = toolingExport?.[conditionKey];
  if (typeof relativeEntry !== "string" || !relativeEntry.startsWith("./")) {
    throw new Error(`Runtime tarball is missing exports["./tooling"].${conditionKey}`);
  }
  return relativeEntry;
}

function tryReadCachedRuntimeTarball(
  cacheDir: string | undefined,
  archiveFilename: string,
  lock: WaffleSdkLock,
): Uint8Array | undefined {
  if (!cacheDir) return undefined;
  const cachedPath = join(cacheDir, archiveFilename);
  const bytes = readCacheFileSafe(cachedPath);
  if (!bytes) return undefined;
  if (bytes.byteLength !== lock.runtime.bytes || sha256Hex(bytes) !== lock.runtime.sha256) {
    throw new Error(`Corrupt cached runtime tarball at "${cachedPath}"`);
  }
  return bytes;
}

async function fetchRuntimeTarballBytes(
  lock: WaffleSdkLock,
  options: RuntimeBootstrapOptions,
): Promise<Uint8Array> {
  if (options.archiveBytes) return options.archiveBytes;
  const archiveFilename = `runtime-${lock.runtime.version}-${lock.runtime.sha256}.tgz`;
  const cacheDir = options.cacheDir ? join(options.cacheDir, "archives") : undefined;
  const cached = tryReadCachedRuntimeTarball(cacheDir, archiveFilename, lock);
  if (cached) return cached;
  if (options.skipNetwork) {
    throw new Error(`Runtime tarball not cached and network disabled: ${lock.runtime.url}`);
  }
  const response = await (options.fetch ?? fetch)(lock.runtime.url, {
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    throw new Error(
      `Failed to fetch runtime tarball ${lock.runtime.url}: HTTP ${response.status} ${response.statusText}`,
    );
  }
  const downloaded = new Uint8Array(await response.arrayBuffer());
  if (downloaded.byteLength !== lock.runtime.bytes) {
    throw new Error(
      `Runtime tarball length ${downloaded.byteLength} !== locked ${lock.runtime.bytes}`,
    );
  }
  const digest = sha256Hex(downloaded);
  if (digest !== lock.runtime.sha256) {
    throw new Error(`Runtime tarball sha256 ${digest} !== locked ${lock.runtime.sha256}`);
  }
  if (cacheDir) writeCacheFileAtomic(cacheDir, archiveFilename, downloaded);
  return downloaded;
}

function verifyToolingEntryBinding(
  canonicalRepoRoot: string,
  installedRoot: string,
  relativeEntry: string,
  resolveEntry: (canonicalRepoRoot: string) => string,
): string {
  const expectedPath = resolve(installedRoot, relativeEntry);
  if (!existsSync(expectedPath)) {
    throw new Error(`Verified runtime is missing tooling entry "${expectedPath}"`);
  }
  const canonicalExpected = realpathSync(expectedPath);
  if (!isPathWithin(canonicalExpected, installedRoot)) {
    throw new Error(`Tooling entry "${canonicalExpected}" escapes verified package root`);
  }
  const resolvedCandidate = resolveEntry(canonicalRepoRoot);
  if (!existsSync(resolvedCandidate)) {
    throw new Error(`Resolved tooling entry does not exist: "${resolvedCandidate}"`);
  }
  const canonicalResolved = realpathSync(resolvedCandidate);
  if (!isPathWithin(canonicalResolved, installedRoot) || canonicalResolved !== canonicalExpected) {
    throw new Error(
      `Resolved tooling entry "${canonicalResolved}" does not match verified checkout entry "${canonicalExpected}"`,
    );
  }
  return canonicalExpected;
}

export async function verifyRuntimeBeforeImport(
  repoRoot: string,
  lock: WaffleSdkLock,
  options: RuntimeBootstrapOptions = {},
): Promise<VerifiedRuntimeTarball> {
  const canonicalRepoRoot = realpathSync(repoRoot);
  const manifestPath = resolve(canonicalRepoRoot, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    readonly dependencies?: Readonly<Record<string, string>>;
  };
  const declaredVersion = manifest.dependencies?.[SDK_LOCK_CONSTANTS.runtimePackageName];
  if (declaredVersion !== lock.runtime.version) {
    throw new Error(
      `package.json pins ${SDK_LOCK_CONSTANTS.runtimePackageName}@${String(declaredVersion)}, expected exact ${lock.runtime.version}`,
    );
  }

  const nodeModulesPath = join(canonicalRepoRoot, "node_modules");
  if (!existsSync(nodeModulesPath) || lstatSync(nodeModulesPath).isSymbolicLink()) {
    throw new Error(`Missing checkout-local node_modules directory under ${canonicalRepoRoot}`);
  }
  const canonicalNodeModules = realpathSync(nodeModulesPath);
  if (canonicalNodeModules !== nodeModulesPath) {
    throw new Error(`Checkout node_modules "${nodeModulesPath}" resolves externally`);
  }

  const checkoutRuntimePath = resolve(canonicalNodeModules, SDK_LOCK_CONSTANTS.runtimePackageName);
  if (!existsSync(checkoutRuntimePath)) {
    throw new Error(
      `Missing installed ${SDK_LOCK_CONSTANTS.runtimePackageName} under ${canonicalRepoRoot}`,
    );
  }
  const installedRoot = realpathSync(checkoutRuntimePath);
  assertInstalledRootWithinCheckout(installedRoot, canonicalNodeModules);

  const archiveBytes = await fetchRuntimeTarballBytes(lock, options);
  if (archiveBytes.byteLength !== lock.runtime.bytes) {
    throw new Error(
      `Runtime tarball length ${archiveBytes.byteLength} !== locked ${lock.runtime.bytes}`,
    );
  }
  const digest = sha256Hex(archiveBytes);
  if (digest !== lock.runtime.sha256) {
    throw new Error(`Runtime tarball sha256 ${digest} !== locked ${lock.runtime.sha256}`);
  }

  const tarballFiles = extractNpmTarGzFiles(archiveBytes);
  const relativeToolingEntry = verifyRuntimeManifestFromTarball(tarballFiles, lock);

  const installedFiles = new Map<string, string>();
  collectInstalledFiles(installedRoot, "", installedFiles);
  if (installedFiles.size !== tarballFiles.size) {
    throw new Error(
      `Installed runtime file count (${installedFiles.size}) does not match verified tarball (${tarballFiles.size})`,
    );
  }
  for (const [relPath, expectedBytes] of tarballFiles) {
    const installedPath = installedFiles.get(relPath);
    if (!installedPath) {
      throw new Error(`Installed runtime is missing verified tarball file "${relPath}"`);
    }
    const actualBytes = readFileSync(installedPath);
    if (Buffer.compare(actualBytes, expectedBytes) !== 0) {
      throw new Error(`Installed runtime file "${relPath}" differs from verified tarball bytes`);
    }
  }

  const toolingEntryPath = verifyToolingEntryBinding(
    canonicalRepoRoot,
    installedRoot,
    relativeToolingEntry,
    options.resolveToolingEntry ?? defaultResolveToolingEntry,
  );

  return {
    lock,
    archiveBytes,
    files: tarballFiles,
    installedRoot,
    checkoutRuntimePath,
    toolingEntryPath,
  };
}
