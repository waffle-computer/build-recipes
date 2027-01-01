import {
  assertMountPath,
  assertSafeRelativePath,
  type ReleaseArtifact,
  type ReleasePayload,
  type ReleasePayloadDescriptor,
} from "../release-schema.ts";

export const INTEGRITY_ERROR_PREFIX = "INTEGRITY_MISMATCH:";
export const ENCODED_SHA256_MISMATCH_PREFIX = "INTEGRITY_MISMATCH: Encoded SHA-256 mismatch:";
export const HTTP_ERROR_PREFIX = "HTTP_ERROR:";

const TAR_BLOCK = 512;
const TAR_EOF_BLOCKS = 2;
const TAR_EOF_BYTES = TAR_BLOCK * TAR_EOF_BLOCKS;
const PAX_LIMIT = 4096;
const SPACE = 0x20;
const HTTP_OK = 200;
const WRITE_CONCURRENCY = 8;

const TAR_TYPE = { FILE: "0", PAX: "x" } as const;
const TAR_HEADER = {
  NAME_END: 100,
  SIZE: 124,
  SIZE_END: 136,
  CHECKSUM: 148,
  TYPE: 156,
  MAGIC: 257,
  VERSION: 263,
  VERSION_END: 265,
  PREFIX: 345,
  PREFIX_END: 500,
} as const;

const OCTAL_CHECKSUM = /^[0-7]{6}\0 $/;
const OCTAL_SIZE = /^[0-7]{11}\0$/;
const USTAR_MAGIC = "ustar\0";
const USTAR_VERSION = "00";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type PayloadTarLimits =
  | {
      readonly tarBytes: number;
      readonly payloadCount: number;
      readonly payloadBytes: number;
    }
  | {
      readonly tarBytes: number;
      readonly payloadCount?: never;
      readonly payloadBytes?: never;
    };

export interface DeterministicPayloadTarOptions {
  readonly label?: string;
  readonly assertAllowedPath?: (path: string) => void;
}

export interface PayloadWriteOptions {
  readonly exclusive?: boolean;
}

export interface PayloadMountFilesystem {
  readonly mkdirp: (path: string) => Promise<unknown>;
  readonly writeFile: (
    path: string,
    data: Uint8Array,
    options?: PayloadWriteOptions,
  ) => Promise<unknown>;
}

export interface MountedPayloadFiles {
  readonly label: string;
  readonly mountPath: string;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

function isAllZero(bytes: Uint8Array, start = 0, end = bytes.byteLength): boolean {
  for (let index = start; index < end; index += 1) {
    if (bytes[index] !== 0) return false;
  }
  return true;
}

function assertSafeTarMemberPath(path: string, label: string): string {
  if (path.length === 0 || path.startsWith("/") || path.includes("\\") || path.includes("\0")) {
    throw new Error(`Unsafe ${label} tar path: ${path}`);
  }
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`Unsafe ${label} tar path: ${path}`);
    }
  }
  return path;
}

/** Join a validated payload `mountPath` and relative tar member path into a canonical VFS path. */
export function joinMountPath(mountPath: string, memberPath: string, label = "payload"): string {
  const safeMount = assertMountPath(mountPath, `${label}.mountPath`);
  const safeMember = assertSafeRelativePath(memberPath, `${label}.memberPath`);
  return safeMount === "/" ? `/${safeMember}` : `${safeMount}/${safeMember}`;
}

function readTarField(bytes: Uint8Array, label: string): string {
  const end = bytes.indexOf(0);
  if (end < 0) return utf8Decoder.decode(bytes);
  if (!isAllZero(bytes, end)) {
    throw new Error(`${label}: non-zero tar name padding`);
  }
  return utf8Decoder.decode(bytes.subarray(0, end));
}

function readHeaderName(header: Uint8Array, label: string): string {
  const name = assertSafeTarMemberPath(
    readTarField(header.subarray(0, TAR_HEADER.NAME_END), label),
    label,
  );
  const prefix = readTarField(header.subarray(TAR_HEADER.PREFIX, TAR_HEADER.PREFIX_END), label);
  return prefix.length > 0 ? assertSafeTarMemberPath(`${prefix}/${name}`, label) : name;
}

function readHeaderSize(header: Uint8Array, label: string): number {
  const magic = utf8Decoder.decode(header.subarray(TAR_HEADER.MAGIC, TAR_HEADER.VERSION));
  const version = utf8Decoder.decode(header.subarray(TAR_HEADER.VERSION, TAR_HEADER.VERSION_END));
  if (magic !== USTAR_MAGIC || version !== USTAR_VERSION) {
    throw new Error(`${label}: invalid ustar magic or version`);
  }
  if (
    !isAllZero(header, TAR_HEADER.TYPE + 1, TAR_HEADER.MAGIC) ||
    !isAllZero(header, TAR_HEADER.VERSION_END, TAR_HEADER.PREFIX) ||
    !isAllZero(header, TAR_HEADER.PREFIX_END, TAR_BLOCK)
  ) {
    throw new Error(`${label}: unexpected tar link or metadata`);
  }
  const sumText = utf8Decoder.decode(header.subarray(TAR_HEADER.CHECKSUM, TAR_HEADER.TYPE));
  let computed = 0;
  for (let index = 0; index < TAR_BLOCK; index += 1) {
    const isChecksum = index >= TAR_HEADER.CHECKSUM && index < TAR_HEADER.TYPE;
    computed += isChecksum ? SPACE : header[index]!;
  }
  if (!OCTAL_CHECKSUM.test(sumText) || Number.parseInt(sumText, 8) !== computed) {
    throw new Error(`${label}: invalid tar checksum`);
  }
  const sizeText = utf8Decoder.decode(header.subarray(TAR_HEADER.SIZE, TAR_HEADER.SIZE_END));
  if (!OCTAL_SIZE.test(sizeText)) {
    throw new Error(`${label}: invalid tar size`);
  }
  return Number.parseInt(sizeText, 8);
}

function parsePaxPath(payload: Uint8Array, label: string): string {
  const record = utf8Decoder.decode(payload);
  const prefix = `${payload.byteLength} path=`;
  if (
    !record.startsWith(prefix) ||
    !record.endsWith("\n") ||
    record.indexOf("\n") !== record.length - 1
  ) {
    throw new Error(`${label}: invalid local PAX path record`);
  }
  return assertSafeTarMemberPath(record.slice(prefix.length, -1), label);
}

function checkAncestorsNotFiles(filePath: string, paths: ReadonlySet<string>, label: string): void {
  let slash = filePath.indexOf("/", filePath.startsWith("/") ? 1 : 0);
  while (slash !== -1) {
    const parent = filePath.slice(0, slash);
    if (paths.has(parent)) {
      throw new Error(`${label}: path collision between file "${parent}" and "${filePath}"`);
    }
    slash = filePath.indexOf("/", slash + 1);
  }
}

export function assertNoFileDirectoryCollisions(paths: ReadonlySet<string>, label: string): void {
  for (const filePath of paths) {
    checkAncestorsNotFiles(filePath, paths, label);
  }
}

/**
 * Single streaming deterministic regular-file-only POSIX ustar/PAX tar reader.
 * Accepts arbitrary chunk boundaries directly from `DecompressionStream("gzip")` or full buffers.
 */
export class DeterministicPayloadTar {
  private readonly header = new Uint8Array(TAR_BLOCK);
  private readonly files = new Map<string, Uint8Array<ArrayBuffer>>();
  private readonly limits: PayloadTarLimits;
  private readonly label: string;
  private readonly assertAllowedPath?: (path: string) => void;
  private target: Uint8Array = this.header;
  private filled = 0;
  private offset = 0;
  private padding = 0;
  private total = 0;
  private endBlocks = 0;
  private pax: string | undefined;
  private readingPax = false;

  constructor(limits: PayloadTarLimits, options: DeterministicPayloadTarOptions = {}) {
    this.limits = limits;
    this.label = options.label ?? "payload";
    this.assertAllowedPath = options.assertAllowedPath;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength > this.limits.tarBytes - this.offset) {
      throw new Error(`Excess ${this.label} tar bytes`);
    }
    let cursor = 0;
    while (cursor < chunk.byteLength) {
      const remaining = this.padding > 0 ? this.padding : this.target.byteLength - this.filled;
      const count = Math.min(chunk.byteLength - cursor, remaining);
      const part = chunk.subarray(cursor, cursor + count);
      cursor += count;
      this.offset += count;
      if (this.padding > 0) {
        this.consumePadding(part, count);
        continue;
      }
      this.target.set(part, this.filled);
      this.filled += count;
      if (this.filled === this.target.byteLength) this.completeTarget();
    }
  }

  private consumePadding(part: Uint8Array, count: number): void {
    if (!isAllZero(part)) {
      throw new Error(`${this.label}: non-zero tar entry padding`);
    }
    this.padding -= count;
  }

  private completeTarget(): void {
    this.filled = 0;
    if (this.target === this.header) {
      this.consumeHeader();
      return;
    }
    if (this.readingPax) this.pax = parsePaxPath(this.target, this.label);
    this.padding = (TAR_BLOCK - (this.target.byteLength % TAR_BLOCK)) % TAR_BLOCK;
    this.target = this.header;
  }

  private consumeHeader(): void {
    const remaining = this.limits.tarBytes - this.offset;
    if (isAllZero(this.header)) {
      this.endBlocks += 1;
      if (this.pax !== undefined || remaining !== TAR_EOF_BYTES - TAR_BLOCK * this.endBlocks) {
        throw new Error(`${this.label}: invalid tar end blocks`);
      }
      return;
    }
    if (this.endBlocks > 0) throw new Error(`${this.label}: trailing tar data`);
    const size = readHeaderSize(this.header, this.label);
    const raw = readHeaderName(this.header, this.label);
    const typeFlag = String.fromCharCode(this.header[TAR_HEADER.TYPE]!);
    if (size > remaining - TAR_EOF_BYTES) {
      throw new Error(`${this.label}: truncated tar member "${raw}"`);
    }
    this.readingPax = typeFlag === TAR_TYPE.PAX;
    if (this.readingPax) {
      if (this.pax !== undefined || size === 0 || size > PAX_LIMIT) {
        throw new Error(`${this.label}: invalid PAX header`);
      }
      this.target = new Uint8Array(size);
      return;
    }
    if (typeFlag !== TAR_TYPE.FILE) {
      throw new Error(`${this.label}: expected regular tar file, got type "${typeFlag}"`);
    }
    const memberPath = this.pax ?? raw;
    this.pax = undefined;
    this.beginFile(memberPath, size);
  }

  private beginFile(memberPath: string, size: number): void {
    this.assertAllowedPath?.(memberPath);
    if (this.files.has(memberPath)) {
      throw new Error(`${this.label}: duplicate tar path "${memberPath}"`);
    }
    const maxCount = this.limits.payloadCount ?? this.limits.tarBytes;
    const maxBytes = this.limits.payloadBytes ?? this.limits.tarBytes;
    if (this.files.size >= maxCount || size > maxBytes - this.total) {
      throw new Error(`Excess ${this.label} payload`);
    }
    this.total += size;
    const bytes = new Uint8Array(size);
    this.files.set(memberPath, bytes);
    if (size > 0) this.target = bytes;
  }

  finish(): Map<string, Uint8Array<ArrayBuffer>> {
    if (this.offset !== this.limits.tarBytes || this.endBlocks !== TAR_EOF_BLOCKS) {
      throw new Error(`${this.label}: truncated tar stream`);
    }
    const { payloadCount, payloadBytes } = this.limits;
    const countMismatch = payloadCount !== undefined && this.files.size !== payloadCount;
    const bytesMismatch = payloadBytes !== undefined && this.total !== payloadBytes;
    if (countMismatch || bytesMismatch) {
      throw new Error(
        `${this.label}: tar totals (${this.files.size} files, ${this.total} bytes) disagree with descriptor`,
      );
    }
    assertNoFileDirectoryCollisions(new Set(this.files.keys()), this.label);
    return this.files;
  }
}

/** Parse a complete uncompressed deterministic tar buffer against a declared descriptor. */
export function parseDeterministicPayloadTar(
  tarBytes: Uint8Array,
  descriptor: Pick<ReleasePayloadDescriptor, "tarBytes" | "payloadCount" | "payloadBytes">,
  label: string,
): ReadonlyMap<string, Uint8Array> {
  if (
    !Number.isSafeInteger(descriptor.tarBytes) ||
    descriptor.tarBytes < TAR_EOF_BYTES ||
    descriptor.tarBytes % TAR_BLOCK !== 0
  ) {
    throw new Error(`${label}: invalid descriptor.tarBytes (${descriptor.tarBytes})`);
  }
  if (tarBytes.byteLength !== descriptor.tarBytes) {
    throw new Error(
      `${label}: tar byte length ${tarBytes.byteLength} !== descriptor.tarBytes ${descriptor.tarBytes}`,
    );
  }
  const parser = new DeterministicPayloadTar(descriptor, { label });
  parser.push(tarBytes);
  return parser.finish();
}

export async function sha256HexWeb(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function cancelReaderQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // Best-effort cancellation on overflow before throwing the integrity error.
  }
}

async function drainBoundedReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  overflowMessage: string,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    const chunk = part.value;
    if (total + chunk.byteLength > maxBytes) {
      await cancelReaderQuietly(reader);
      throw new Error(overflowMessage);
    }
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  return concatChunks(chunks, total);
}

/**
 * Stream a Response body up to `maxBytes`, cancelling the underlying reader immediately on
 * overflow rather than buffering an unbounded payload to EOF.
 */
export async function readResponseBytesBounded(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error(`Invalid maxBytes for ${label}`);
  }
  if (!response.body) {
    throw new Error(`${INTEGRITY_ERROR_PREFIX} ${label} missing readable body`);
  }
  const reader = response.body.getReader();
  try {
    return await drainBoundedReader(
      reader,
      maxBytes,
      `${INTEGRITY_ERROR_PREFIX} ${label} exceeds byte limit ${maxBytes}`,
    );
  } finally {
    reader.releaseLock();
  }
}

/**
 * Decompress a gzip stream while bounding decoded output to `maxBytes`.
 */
export async function gunzipBounded(
  encoded: Uint8Array,
  maxBytes: number,
  label = "payload",
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error("Invalid maxBytes for gzip decompression");
  }
  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const copy = new Uint8Array(encoded.byteLength);
  copy.set(encoded);
  const writePromise = writer
    .write(copy)
    .then(() => writer.close())
    .catch(() => {});
  try {
    const output = await drainBoundedReader(
      reader,
      maxBytes,
      `${INTEGRITY_ERROR_PREFIX} Decompressed ${label} exceeds declared byte length (${maxBytes})`,
    );
    await writePromise;
    return output;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(INTEGRITY_ERROR_PREFIX)) throw error;
    throw new Error(`${INTEGRITY_ERROR_PREFIX} Gzip decompression failed: ${String(error)}`);
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
}

async function pumpTarReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  parser: DeterministicPayloadTar,
  maxTarBytes: number,
  label: string,
): Promise<Map<string, Uint8Array<ArrayBuffer>>> {
  let seenBytes = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    seenBytes += part.value.byteLength;
    if (seenBytes > maxTarBytes) {
      await cancelReaderQuietly(reader);
      throw new Error(
        `${INTEGRITY_ERROR_PREFIX} Decompressed ${label} exceeds declared tarBytes (${maxTarBytes})`,
      );
    }
    parser.push(part.value);
  }
  return parser.finish();
}

/**
 * Stream a gzipped payload archive directly into `DeterministicPayloadTar` without buffering
 * the entire uncompressed tar in memory.
 */
export async function inflateDeterministicPayloadTar(
  compressed: Uint8Array,
  descriptor: Pick<ReleasePayloadDescriptor, "tarBytes" | "payloadCount" | "payloadBytes">,
  label: string,
): Promise<ReadonlyMap<string, Uint8Array>> {
  if (
    !Number.isSafeInteger(descriptor.tarBytes) ||
    descriptor.tarBytes < TAR_EOF_BYTES ||
    descriptor.tarBytes % TAR_BLOCK !== 0
  ) {
    throw new Error(`${label}: invalid descriptor.tarBytes (${descriptor.tarBytes})`);
  }
  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const writePromise = writer
    .write(copy)
    .then(() => writer.close())
    .catch(() => {});
  const parser = new DeterministicPayloadTar(descriptor, { label });
  try {
    const files = await pumpTarReader(reader, parser, descriptor.tarBytes, label);
    await writePromise;
    return files;
  } catch (error) {
    await cancelReaderQuietly(reader);
    throw error;
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
}

/**
 * Verify compressed payload bytes against descriptor/artifact SHA-256 BEFORE decompression,
 * then stream-inflate directly into `DeterministicPayloadTar`.
 */
export async function verifyPayloadArchiveBytes(
  fetchedBytes: Uint8Array,
  payload: Pick<ReleasePayload, "filename" | "descriptor">,
  artifact: Pick<ReleaseArtifact, "bytes" | "sha256">,
): Promise<ReadonlyMap<string, Uint8Array>> {
  if (fetchedBytes.byteLength !== artifact.bytes) {
    throw new Error(
      `${INTEGRITY_ERROR_PREFIX} Encoded byte length mismatch for ${payload.filename}: ${fetchedBytes.byteLength} !== ${artifact.bytes}`,
    );
  }
  const actualSha = await sha256HexWeb(fetchedBytes);
  if (actualSha !== artifact.sha256) {
    throw new Error(`${ENCODED_SHA256_MISMATCH_PREFIX} ${actualSha} !== ${artifact.sha256}`);
  }
  return inflateDeterministicPayloadTar(fetchedBytes, payload.descriptor, payload.filename);
}

/**
 * Fetch, verify, stream-decompress, and parse a declared release payload `.tgz` archive.
 * Enforces HTTP 200 and bounded streaming reads before SHA-256 verification.
 */
export async function fetchVerifiedPayloadFiles(
  assetBase: string,
  payload: Pick<ReleasePayload, "filename" | "descriptor">,
  artifact: Pick<ReleaseArtifact, "filename" | "bytes" | "sha256">,
  fetchedUrls: string[],
  urlOverride?: string,
): Promise<ReadonlyMap<string, Uint8Array>> {
  const url = urlOverride ?? new URL(payload.filename, assetBase).href;
  if (!urlOverride) fetchedUrls.push(url);
  const response = await fetch(url, { mode: "cors", credentials: "omit" });
  if (response.status !== HTTP_OK) {
    throw new Error(`${HTTP_ERROR_PREFIX} Payload fetch failed: HTTP ${response.status}`);
  }
  const fetched = await readResponseBytesBounded(response, artifact.bytes, payload.filename);
  return verifyPayloadArchiveBytes(fetched, payload, artifact);
}

function parentDirectory(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  return slash <= 0 ? "" : filePath.slice(0, slash);
}

function collectMountedTargets(
  payload: MountedPayloadFiles,
  resolved: Map<string, Uint8Array>,
  directories: Set<string>,
): void {
  for (const [memberPath, bytes] of payload.files) {
    const targetPath = joinMountPath(payload.mountPath, memberPath, payload.label);
    if (resolved.has(targetPath)) {
      throw new Error(
        `${payload.label}: mounted path collision at "${targetPath}" across payloads`,
      );
    }
    resolved.set(targetPath, bytes);
    const parent = parentDirectory(targetPath);
    if (parent.length > 0) directories.add(parent);
  }
}

interface ExclusiveBatchState {
  cursor: number;
  failed: boolean;
  firstError: unknown;
}

async function runExclusiveWorker(
  filesystem: PayloadMountFilesystem,
  entries: readonly (readonly [string, Uint8Array])[],
  state: ExclusiveBatchState,
): Promise<void> {
  while (!state.failed && state.cursor < entries.length) {
    const [targetPath, bytes] = entries[state.cursor++]!;
    try {
      await filesystem.writeFile(targetPath, bytes, { exclusive: true });
    } catch (error) {
      if (!state.failed) {
        state.failed = true;
        state.firstError = error;
      }
      return;
    }
  }
}

async function writeExclusiveBatch(
  filesystem: PayloadMountFilesystem,
  entries: readonly (readonly [string, Uint8Array])[],
): Promise<void> {
  const state: ExclusiveBatchState = { cursor: 0, failed: false, firstError: undefined };
  const workerCount = Math.min(WRITE_CONCURRENCY, entries.length);
  await Promise.allSettled(
    Array.from({ length: workerCount }, () => runExclusiveWorker(filesystem, entries, state)),
  );
  if (state.failed) throw state.firstError;
}

/**
 * Mount one or more verified payload archives into a Waffle runtime filesystem, failing closed
 * on duplicate target paths, file-vs-directory collisions, or existing VFS files (`exclusive: true`).
 */
export async function hydrateMountedPayloads(
  filesystem: PayloadMountFilesystem,
  mounted: readonly MountedPayloadFiles[],
): Promise<readonly string[]> {
  const resolved = new Map<string, Uint8Array>();
  const directories = new Set<string>();
  for (const payload of mounted) {
    collectMountedTargets(payload, resolved, directories);
  }
  assertNoFileDirectoryCollisions(new Set(resolved.keys()), "mounted payloads");
  const orderedDirectories = Array.from(directories);
  orderedDirectories.sort();
  for (const dir of orderedDirectories) {
    await filesystem.mkdirp(dir);
  }
  const entries = Array.from(resolved.entries());
  await writeExclusiveBatch(filesystem, entries);
  return entries.map(([targetPath]) => targetPath);
}
