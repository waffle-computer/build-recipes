import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { configPayloadFixture } from "../tools/payloads/config-fixture.ts";
import { createDeterministicTarGz } from "@waffle-os/runtime/tooling";
import {
  BASE_FAMILIES,
  CANONICAL_FAMILIES,
  CANONICAL_PROGRAM_COUNT,
  CANONICAL_PROGRAMS,
  expectedAssetBase,
  FAMILY,
  LICENSE_POLICY,
  MEDIA_TYPES,
  payloadFilename,
  PYTHON_CONTRACT,
  PYTHON_STDLIB_PAYLOAD,
  RELEASE_OPERATIONS,
  RELEASE_SCHEMA_VERSION,
  REQUIRED_SYMBOL_PROGRAM_IDS,
  requiredTargetsForFamily,
  SOURCE_RECEIPT_SCHEMA,
  TAG_STATES,
  THREADED_PROGRAM_IDS,
  WASI_TARGETS,
  type CanonicalFamily,
  type ProgramReleaseCatalog,
  type ReleaseArtifact,
  type ReleaseFamily,
  type ReleasePayload,
  type ReleaseProgram,
} from "../tools/release-schema.ts";
import { readCommittedSdkLock } from "../tools/runtime-bootstrap.ts";
import {
  computeReleaseSums,
  errorCacheControl,
  immutableCacheControl,
  mediaType,
  mediaTypeFor,
  registry,
  releaseFiles,
  releaseKey,
  rulePhase,
  zoneRules,
} from "./program-registry.ts";
import { runFixture } from "./program-registry-fixture.ts";
import { CloudflareApi, hostingMode, reconcile, rulesMatch } from "./program-registry-hosting.ts";
import {
  planRelease,
  publishRelease,
  readBack,
  RegistryOrigin,
  uploadOnce,
  uploadOutcome,
} from "./publish-program-registry.ts";

/** The tests write hundreds of files, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

const REPO_ROOT = resolve(import.meta.dirname, "..");
/** Each program is published with a gzip and a Brotli copy. */
const COMPANIONS_PER_PROGRAM = 2;
const SOURCE_COMMIT = "1".repeat(40);
const FAMILY_TREE = "2".repeat(40);

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function minimalWasmBytes(seed: number): Buffer {
  return Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, seed & 0xff]);
}

interface SyntheticReleaseFixture {
  readonly dir: string;
  readonly tag: string;
  readonly catalog: ProgramReleaseCatalog;
  readonly catalogSha256: string;
  readonly runtimeBytes: Uint8Array<ArrayBuffer>;
}

function syntheticPreparedReceipt(id: string): Readonly<Record<string, unknown>> {
  if (id === FAMILY.BTOP) return { profile: "supervised-thread", fork: null };
  if (id === "git") return { profile: "supervised-thread", fork: "continuation" };
  if (id === "dash" || id === "bash" || id === "init") {
    return { profile: "ordinary", fork: "continuation" };
  }
  return { profile: "shared" };
}

function buildSyntheticFamilyFiles(
  assetsDir: string,
  family: CanonicalFamily,
  familyIndex: number,
  lock: ReturnType<typeof readCommittedSdkLock>,
  runtimeSha256: string,
): ReleaseFamily {
  const artifacts: ReleaseArtifact[] = [];
  const programs: ReleaseProgram[] = [];
  const writeArtifact = (filename: string, logicalPath: string, content: Buffer) => {
    writeFileSync(join(assetsDir, filename), content);
    artifacts.push({
      filename,
      path: logicalPath,
      bytes: content.byteLength,
      sha256: sha256Hex(content),
      mediaType: mediaTypeFor(filename),
    });
  };

  for (const [programIndex, id] of CANONICAL_PROGRAMS[family].entries()) {
    const raw = minimalWasmBytes(familyIndex * 40 + programIndex);
    const gz = gzipSync(raw);
    const br = brotliCompressSync(raw);
    const deriv = Buffer.from(JSON.stringify({ program: id, family }) + "\n");
    writeArtifact(`${id}.wasm`, `dist/${id}.wasm`, raw);
    writeArtifact(`${id}.wasm.gz`, `dist/${id}.wasm.gz`, gz);
    writeArtifact(`${id}.wasm.br`, `dist/${id}.wasm.br`, br);
    writeArtifact(`${id}-program.json`, `dist/${id}-program.json`, deriv);
    let symbols: string | undefined;
    if (REQUIRED_SYMBOL_PROGRAM_IDS.has(id)) {
      symbols = `${id}-symbols.json`;
      writeArtifact(symbols, `dist/${symbols}`, Buffer.from('{"names":[]}\n'));
    }
    const isPython = id === PYTHON_CONTRACT.programId;
    programs.push({
      id,
      target: THREADED_PROGRAM_IDS.has(id) ? WASI_TARGETS.wasip1Threads : WASI_TARGETS.wasip1,
      path: isPython ? PYTHON_CONTRACT.installPath : `/usr/bin/${id}`,
      aliases: isPython ? Array.from(PYTHON_CONTRACT.aliases) : [],
      wasm: `${id}.wasm`,
      gzip: `${id}.wasm.gz`,
      brotli: `${id}.wasm.br`,
      copies: [],
      derivation: `${id}-program.json`,
      prepared: syntheticPreparedReceipt(id),
      ...(symbols ? { symbols } : {}),
    });
  }

  const notices = Buffer.from(`Notices for ${family}\n`);
  writeArtifact(`${family}-NOTICES.txt`, "dist/THIRD_PARTY_NOTICES.txt", notices);

  const payloads: ReleasePayload[] = [];
  if (family === FAMILY.BTOP || family === FAMILY.FASTFETCH) {
    const { bytes, payload } = configPayloadFixture(REPO_ROOT, family);
    writeArtifact(payload.filename, `dist/${payload.filename}`, Buffer.from(bytes));
    payloads.push(payload);
  }
  if (family === FAMILY.PYTHON) {
    const stdlibTar = createDeterministicTarGz([
      { path: "usr/local/lib/python3.15/os.py", bytes: Buffer.from("pass\n"), mode: 0o644 },
    ]);
    const producer = Buffer.from('{"schema":"waffle-python-build/1"}\n');
    writeArtifact("python-build.json", "dist/python-build.json", producer);
    const stdlibFilename = payloadFilename(FAMILY.PYTHON, PYTHON_STDLIB_PAYLOAD);
    writeArtifact(stdlibFilename, `dist/${stdlibFilename}`, stdlibTar);
    payloads.push({
      name: PYTHON_STDLIB_PAYLOAD,
      filename: stdlibFilename,
      mountPath: "/",
      descriptor: {
        compressedBytes: stdlibTar.byteLength,
        compressedSha256: sha256Hex(stdlibTar),
        tarBytes: 1024,
        payloadCount: 1,
        payloadBytes: 5,
      },
    });
  }

  const sortedArtifacts = artifacts.toSorted((left, right) =>
    left.filename.localeCompare(right.filename),
  );
  const spdx = { schema: "waffle-spdx-closure/1", effectiveSpdx: "MIT" };
  const readmePath = `packages/${family}/README.md`;
  const readmeBytes = Buffer.from(`# ${family}\n`);
  const sourceManifestBytes = Buffer.from(
    JSON.stringify({
      schema: SOURCE_RECEIPT_SCHEMA,
      family,
      sourceCommit: SOURCE_COMMIT,
      sourceTree: FAMILY_TREE,
      kernelCommit: lock.runtime.kernelCommit,
      runtimeVersion: lock.runtime.version,
      runtimeSha256,
      wafflifyTag: lock.wafflify.tag,
      wafflifySha256: lock.wafflify.sha256,
      targets: Array.from(requiredTargetsForFamily(family)),
      spdxSha256: sha256Hex(JSON.stringify(spdx)),
      spdx,
      publicArtifacts: sortedArtifacts.map((item) => ({
        path: item.filename,
        filename: item.filename,
        bytes: item.bytes,
        sha256: item.sha256,
        mediaType: item.mediaType,
      })),
      files: [{ path: readmePath, bytes: readmeBytes.byteLength, sha256: sha256Hex(readmeBytes) }],
    }) + "\n",
  );
  const sourceArchiveBytes = createDeterministicTarGz([
    { path: "CORRESPONDING-SOURCE-MANIFEST.json", bytes: sourceManifestBytes, mode: 0o644 },
    { path: readmePath, bytes: readmeBytes, mode: 0o644 },
  ]);
  const sourceSha = sha256Hex(sourceArchiveBytes);
  const sourceFilename = `${family}-source-${sourceSha}.tar.gz`;
  writeFileSync(join(assetsDir, sourceFilename), sourceArchiveBytes);

  return {
    name: family,
    sourceDirectory: `packages/${family}`,
    sourceTree: FAMILY_TREE,
    waffleHostInterface: lock.runtime.waffleHostInterface,
    programs,
    artifacts: sortedArtifacts,
    spdx,
    correspondingSource: {
      schema: SOURCE_RECEIPT_SCHEMA,
      filename: sourceFilename,
      bytes: sourceArchiveBytes.byteLength,
      sha256: sourceSha,
      manifestSha256: sha256Hex(sourceManifestBytes),
      sourceCommit: SOURCE_COMMIT,
      sourceTree: FAMILY_TREE,
    },
    payloads,
    requires: [],
  };
}

function createSyntheticReleaseDir(
  options: {
    readonly tag?: string;
    readonly operation?: "publish" | "dry-run";
    readonly families?: readonly CanonicalFamily[];
  } = {},
): SyntheticReleaseFixture {
  const lock = readCommittedSdkLock(REPO_ROOT);
  const tag = options.tag ?? "programs-v0.0.99";
  const operation = options.operation ?? RELEASE_OPERATIONS.publish;
  const selected = options.families ?? CANONICAL_FAMILIES;
  const dir = mkdtempSync(join(tmpdir(), "waffle-registry-fixture-"));
  const runtimeBytes = new Uint8Array(new ArrayBuffer(64));
  runtimeBytes.fill(0x5a);
  const runtimeSha256 = sha256Hex(runtimeBytes);

  const families = selected.map((family, index) =>
    buildSyntheticFamilyFiles(dir, family, index, lock, runtimeSha256),
  );
  const catalog: ProgramReleaseCatalog = {
    schema: RELEASE_SCHEMA_VERSION,
    operation,
    tag,
    version: tag.slice("programs-v".length),
    sourceCommit: SOURCE_COMMIT,
    dirty: false,
    tagState: TAG_STATES.cleanAnnotated,
    assetBase: expectedAssetBase(tag),
    runtime: {
      name: "@waffle-os/runtime",
      version: lock.runtime.version,
      url: lock.runtime.url,
      bytes: runtimeBytes.byteLength,
      sha256: sha256Hex(runtimeBytes),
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
    licenseGate: {
      passed: true,
      basePolicy: LICENSE_POLICY.permissive,
      families: selected.map((family) => ({
        family,
        category: LICENSE_POLICY.permissive,
        expression: "MIT",
      })),
    },
    baseFamilies: BASE_FAMILIES,
    families,
  };

  const { sums, sourceSums } = computeReleaseSums(catalog);
  writeFileSync(join(dir, releaseFiles.sums), sums);
  writeFileSync(join(dir, releaseFiles.sourceSums), sourceSums);
  const catalogBytes = Buffer.from(`${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  writeFileSync(join(dir, releaseFiles.manifest), catalogBytes);
  writeFileSync(join(dir, releaseFiles.catalog), catalogBytes);

  return { dir, tag, catalog, catalogSha256: sha256Hex(catalogBytes), runtimeBytes };
}

interface StoredR2Entry {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly contentType: string;
  readonly cacheControl: string;
  readonly contentEncoding: string | null;
  readonly etag: string;
}

async function handleMockR2Put(
  request: Request,
  key: string,
  store: Map<string, StoredR2Entry>,
  putOrder: string[],
  options: {
    readonly failOnKey?: string;
    readonly forceStoredEncodingOnKey?: string;
  },
): Promise<Response> {
  if (options.failOnKey === key) {
    return new Response("<Error><Code>InternalError</Code></Error>", { status: 500 });
  }
  if (request.headers.get("if-none-match") === "*" && store.has(key)) {
    return new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 });
  }
  const raw = new Uint8Array(await request.arrayBuffer());
  const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
  bytes.set(raw);
  store.set(key, {
    bytes,
    contentType: request.headers.get("content-type") ?? "application/octet-stream",
    cacheControl: request.headers.get("cache-control") ?? "",
    contentEncoding: options.forceStoredEncodingOnKey === key ? "gzip" : null,
    etag: `"${sha256Hex(bytes)}"`,
  });
  putOrder.push(key);
  return new Response(null, { status: 200 });
}

function buildMockR2ReadHeaders(
  entry: StoredR2Entry,
  acceptEncoding: string | null,
): Record<string, string> {
  const baseHeaders: Record<string, string> = {
    "content-type": entry.contentType,
    "cache-control": entry.cacheControl,
    etag: entry.etag,
  };
  if (entry.contentEncoding !== null) {
    return {
      ...baseHeaders,
      "content-encoding": entry.contentEncoding,
      "content-length": String(entry.bytes.byteLength),
    };
  }
  const compressibleText =
    entry.contentType.startsWith("text/") || entry.contentType === mediaType.json;
  if (compressibleText && acceptEncoding !== "identity") {
    // Mirror Cloudflare R2 S3 transfer compression when Accept-Encoding: identity is omitted.
    return { ...baseHeaders, "content-encoding": "gzip" };
  }
  return { ...baseHeaders, "content-length": String(entry.bytes.byteLength) };
}

function createMockR2Origin(
  options: {
    readonly failOnKey?: string;
    readonly forceStoredEncodingOnKey?: string;
  } = {},
) {
  const store = new Map<string, StoredR2Entry>();
  const putOrder: string[] = [];
  const readBackHeaders: {
    readonly key: string;
    readonly method: string;
    readonly acceptEncoding: string | null;
  }[] = [];

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const bucketPrefix = `/${registry.bucket}/`;
    const key = url.pathname.startsWith(bucketPrefix)
      ? url.pathname.slice(bucketPrefix.length)
      : url.pathname.slice(1);

    if (request.method === "PUT") {
      return await handleMockR2Put(request, key, store, putOrder, options);
    }

    if (request.method === "HEAD" || request.method === "GET") {
      const acceptEncoding = request.headers.get("accept-encoding");
      readBackHeaders.push({
        key,
        method: request.method,
        acceptEncoding,
      });
      const entry = store.get(key);
      if (!entry) return new Response("Not Found", { status: 404 });
      return new Response(request.method === "HEAD" ? null : entry.bytes, {
        status: 200,
        headers: buildMockR2ReadHeaders(entry, acceptEncoding),
      });
    }

    if (request.method === "DELETE") {
      store.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response("Method Not Allowed", { status: 405 });
  }) as typeof fetch;

  return {
    store,
    putOrder,
    readBackHeaders,
    api: {
      endpoint: `https://account.r2.cloudflarestorage.com/${registry.bucket}`,
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "SECRETEXAMPLE",
      fetch: fetchImpl,
    },
  };
}

function createMockPublicEdgeFetch(
  store: ReadonlyMap<string, StoredR2Entry>,
  options: {
    readonly edgeCompressWasm?: boolean;
    readonly doubleCompressGzipFilename?: string;
    readonly leakStoredEncodingOnIdentity?: string;
  } = {},
): typeof fetch {
  const hits = new Map<string, number>();
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const key = url.pathname.slice(1);
    const publicHeaders: Record<string, string> = {
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    };
    const entry = store.get(key);
    if (!entry) {
      return new Response("Not Found", {
        status: 404,
        headers: {
          ...publicHeaders,
          "cache-control": errorCacheControl,
          "cf-cache-status": "MISS",
        },
      });
    }
    if (request.headers.get("if-none-match") === entry.etag) {
      return new Response(null, {
        status: 304,
        headers: { ...publicHeaders, "cache-control": entry.cacheControl, etag: entry.etag },
      });
    }
    const seenCount = (hits.get(key) ?? 0) + 1;
    hits.set(key, seenCount);
    const acceptEncoding = request.headers.get("accept-encoding") ?? "";
    const headers: Record<string, string> = {
      ...publicHeaders,
      "content-type": entry.contentType,
      "cache-control": entry.cacheControl,
      etag: entry.etag,
      "cf-cache-status": seenCount > 1 ? "HIT" : "MISS",
    };

    const filename = key.split("/").pop() ?? "";
    const isIdentity = acceptEncoding === "identity";
    if (isIdentity && options.leakStoredEncodingOnIdentity === filename) {
      headers["content-encoding"] = "gzip";
    } else if (!isIdentity && options.doubleCompressGzipFilename === filename) {
      headers["content-encoding"] = "gzip";
    } else if (!isIdentity && options.edgeCompressWasm && entry.contentType === mediaType.wasm) {
      headers["content-encoding"] = "br";
    }

    return new Response(request.method === "HEAD" ? null : entry.bytes, { status: 200, headers });
  }) as typeof fetch;
}

async function runPublishOrderAndRetryChecks(): Promise<void> {
  const fixture = createSyntheticReleaseDir();
  try {
    const mockR2 = createMockR2Origin();
    const runtimeFetch = (async (url: RequestInfo | URL) => {
      assert.equal(requestUrl(url), fixture.catalog.runtime.url);
      return new Response(fixture.runtimeBytes, { status: 200 });
    }) as typeof fetch;

    const first = await publishRelease(fixture.dir, mockR2.api, {
      expectedCatalogSha256: fixture.catalogSha256,
      fetchImpl: runtimeFetch,
    });
    expect(first.catalogSha256).toBe(fixture.catalogSha256);
    expect(first.objects.every((obj) => obj.outcome === uploadOutcome.created)).toBe(true);

    // Verify strict upload ordering: payloads -> sources -> sums -> program-release.json -> catalog.json.
    const filenames = first.objects.map((obj) => obj.filename);
    const lastPayloadIdx = Math.max(
      ...filenames.map((name, idx) =>
        !name.includes("-source-") &&
        name !== releaseFiles.sums &&
        name !== releaseFiles.sourceSums &&
        name !== releaseFiles.manifest &&
        name !== releaseFiles.catalog
          ? idx
          : -1,
      ),
    );
    const firstSourceIdx = filenames.findIndex((name) => name.includes("-source-"));
    const lastSourceIdx = filenames.findLastIndex((name) => name.includes("-source-"));
    const sumsIdx = filenames.indexOf(releaseFiles.sums);
    const sourceSumsIdx = filenames.indexOf(releaseFiles.sourceSums);
    const manifestIdx = filenames.indexOf(releaseFiles.manifest);
    const catalogIdx = filenames.indexOf(releaseFiles.catalog);
    expect(lastPayloadIdx).toBeLessThan(firstSourceIdx);
    expect(lastSourceIdx).toBeLessThan(sumsIdx);
    expect(sumsIdx).toBeLessThan(sourceSumsIdx);
    expect(sourceSumsIdx).toBeLessThan(manifestIdx);
    expect(manifestIdx).toBeLessThan(catalogIdx);
    expect(catalogIdx).toBe(filenames.length - 1);

    // Verify every signed GET and HEAD readBack used Accept-Encoding: identity.
    const getReads = mockR2.readBackHeaders.filter((item) => item.method === "GET");
    const headReads = mockR2.readBackHeaders.filter((item) => item.method === "HEAD");
    expect(getReads.length).toBeGreaterThanOrEqual(first.objects.length);
    expect(headReads.length).toBeGreaterThanOrEqual(first.objects.length);
    expect(getReads.every((item) => item.acceptEncoding === "identity")).toBe(true);
    expect(headReads.every((item) => item.acceptEncoding === "identity")).toBe(true);

    // Identical retry must return outcome: "identical" for every object and send identity on 412 HEAD too.
    const headCountBeforeRetry = headReads.length;
    const retry = await publishRelease(fixture.dir, mockR2.api, {
      expectedCatalogSha256: fixture.catalogSha256,
      fetchImpl: runtimeFetch,
    });
    expect(retry.objects.every((obj) => obj.outcome === uploadOutcome.identical)).toBe(true);
    const retryHeadReads = mockR2.readBackHeaders
      .filter((item) => item.method === "HEAD")
      .slice(headCountBeforeRetry);
    expect(retryHeadReads.length).toBeGreaterThanOrEqual(retry.objects.length * 2);
    expect(retryHeadReads.every((item) => item.acceptEncoding === "identity")).toBe(true);

    // Conflict on HTTP 412 (different bytes) must fail closed without overwriting.
    const origin = new RegistryOrigin(mockR2.api);
    const targetKey = releaseKey(fixture.tag, "awk.wasm");
    const originalBytes = mockR2.store.get(targetKey)!.bytes;
    const conflictObj = {
      key: targetKey,
      filename: "awk.wasm",
      bytes: new Uint8Array(new ArrayBuffer(4)),
      sha256: sha256Hex(new Uint8Array(4)),
      contentType: mediaType.wasm,
    };
    await assert.rejects(uploadOnce(origin, conflictObj), /already exists with different bytes/);
    expect(Buffer.compare(mockR2.store.get(targetKey)!.bytes, originalBytes)).toBe(0);

    // Conflict on HTTP 412 with different metadata (wrong Content-Type) must fail closed.
    const existing = mockR2.store.get(targetKey)!;
    mockR2.store.set(targetKey, { ...existing, contentType: "application/octet-stream" });
    const matchingBytesObj = {
      key: targetKey,
      filename: "awk.wasm",
      bytes: originalBytes,
      sha256: sha256Hex(originalBytes),
      contentType: mediaType.wasm,
    };
    await assert.rejects(uploadOnce(origin, matchingBytesObj), /content-type mismatch/);
    mockR2.store.set(targetKey, existing);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
}

async function runPartialUploadAndStoredEncodingChecks(): Promise<void> {
  const fixture = createSyntheticReleaseDir();
  try {
    const runtimeFetch = (async () =>
      new Response(fixture.runtimeBytes, { status: 200 })) as unknown as typeof fetch;

    // Partial upload failure stops before uploading catalog.json.
    const partialR2 = createMockR2Origin({ failOnKey: releaseKey(fixture.tag, releaseFiles.sums) });
    await assert.rejects(
      publishRelease(fixture.dir, partialR2.api, { fetchImpl: runtimeFetch }),
      /upload failed with HTTP 500/,
    );
    expect(partialR2.store.has(releaseKey(fixture.tag, releaseFiles.catalog))).toBe(false);

    // Signed readBack rejects non-null stored Content-Encoding on application/wasm, gzip, and brotli.
    for (const filename of ["awk.wasm", "awk.wasm.gz", "awk.wasm.br"] as const) {
      const encodedR2 = createMockR2Origin({
        forceStoredEncodingOnKey: releaseKey(fixture.tag, filename),
      });
      const plan = planRelease(fixture.dir);
      const obj = plan.objects.find((entry) => entry.filename === filename)!;
      const origin = new RegistryOrigin(encodedR2.api);
      await uploadOnce(origin, obj);
      await assert.rejects(readBack(origin, obj), /must not carry stored content-encoding/);
    }
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
}

async function runPlanRejectionChecks(): Promise<void> {
  const dryRunFixture = createSyntheticReleaseDir({ operation: RELEASE_OPERATIONS.dryRun });
  const subsetFixture = createSyntheticReleaseDir({ families: [FAMILY.AWK] });
  const badSumsFixture = createSyntheticReleaseDir();
  try {
    assert.throws(() => planRelease(dryRunFixture.dir), /Only publish releases can be uploaded/);
    assert.throws(
      () => planRelease(subsetFixture.dir),
      new RegExp(`Full release requires all ${CANONICAL_FAMILIES.length}`),
    );
    assert.throws(
      () => planRelease(badSumsFixture.dir, { expectedCatalogSha256: "0".repeat(64) }),
      /catalog\.json sha256/,
    );
    writeFileSync(join(badSumsFixture.dir, releaseFiles.sums), "0".repeat(64) + "  awk.wasm\n");
    assert.throws(() => planRelease(badSumsFixture.dir), /SHA256SUMS: bytes on disk differ/);
  } finally {
    rmSync(dryRunFixture.dir, { recursive: true, force: true });
    rmSync(subsetFixture.dir, { recursive: true, force: true });
    rmSync(badSumsFixture.dir, { recursive: true, force: true });
  }
}

async function runAnonymousFixtureReadbackChecks(): Promise<void> {
  const fixture = createSyntheticReleaseDir();
  try {
    const mockR2 = createMockR2Origin();
    const runtimeFetch = (async () =>
      new Response(fixture.runtimeBytes, { status: 200 })) as unknown as typeof fetch;
    await publishRelease(fixture.dir, mockR2.api, { fetchImpl: runtimeFetch });

    // 1. Clean readback with benign edge compression on raw application/wasm passes!
    const okEdgeFetch = createMockPublicEdgeFetch(mockR2.store, { edgeCompressWasm: true });
    const report = await runFixture({
      releaseId: fixture.tag,
      catalogSha256: fixture.catalogSha256,
      fetchImpl: okEdgeFetch,
    });
    expect(report.verifiedSources).toBe(CANONICAL_FAMILIES.length);
    expect(report.verifiedCompanions).toBe(CANONICAL_PROGRAM_COUNT * COMPANIONS_PER_PROGRAM);

    // 2. Double-compressed precompressed artifact (.wasm.gz) must fail closed!
    const badGzipEdge = createMockPublicEdgeFetch(mockR2.store, {
      doubleCompressGzipFilename: "awk.wasm.gz",
    });
    await assert.rejects(
      runFixture({
        releaseId: fixture.tag,
        catalogSha256: fixture.catalogSha256,
        fetchImpl: badGzipEdge,
      }),
      /must not be double-compressed/,
    );

    // 3. Double-compressed brotli companion (.wasm.br) must fail closed!
    const badBrotliEdge = createMockPublicEdgeFetch(mockR2.store, {
      doubleCompressGzipFilename: "awk.wasm.br",
    });
    await assert.rejects(
      runFixture({
        releaseId: fixture.tag,
        catalogSha256: fixture.catalogSha256,
        fetchImpl: badBrotliEdge,
      }),
      /must not be double-compressed/,
    );

    // 4. Stored Content-Encoding on identity/HEAD probe for raw wasm must fail closed!
    const badStoredEncoding = createMockPublicEdgeFetch(mockR2.store, {
      leakStoredEncodingOnIdentity: "awk.wasm",
    });
    await assert.rejects(
      runFixture({
        releaseId: fixture.tag,
        catalogSha256: fixture.catalogSha256,
        fetchImpl: badStoredEncoding,
      }),
      /stored metadata must not set content-encoding/,
    );

    // 5. Wrong pinned catalogSha256 fails before parsing.
    await assert.rejects(
      runFixture({
        releaseId: fixture.tag,
        catalogSha256: "f".repeat(64),
        fetchImpl: okEdgeFetch,
      }),
      /digest mismatch/,
    );

    // 6. Archive containing two files (README + hidden extra) with duplicate manifest record for README must fail closed!
    const awkFamily = fixture.catalog.families.find((entry) => entry.name === FAMILY.AWK)!;
    const readmePath = "packages/awk/README.md";
    const readmeBytes = Buffer.from("# awk\n");
    const hiddenBytes = Buffer.from("unchecked payload\n");
    const dupManifestBytes = Buffer.from(
      JSON.stringify({
        schema: SOURCE_RECEIPT_SCHEMA,
        family: FAMILY.AWK,
        sourceCommit: fixture.catalog.sourceCommit,
        sourceTree: awkFamily.sourceTree,
        kernelCommit: fixture.catalog.runtime.commit,
        runtimeVersion: fixture.catalog.runtime.version,
        runtimeSha256: fixture.catalog.runtime.sha256,
        wafflifyTag: fixture.catalog.wafflify.tag,
        wafflifySha256: fixture.catalog.wafflify.archive.sha256,
        targets: Array.from(requiredTargetsForFamily(FAMILY.AWK)),
        spdxSha256: sha256Hex(JSON.stringify(awkFamily.spdx)),
        spdx: awkFamily.spdx,
        publicArtifacts: awkFamily.artifacts.map((item) => ({
          path: item.filename,
          filename: item.filename,
          bytes: item.bytes,
          sha256: item.sha256,
          mediaType: item.mediaType,
        })),
        files: [
          { path: readmePath, bytes: readmeBytes.byteLength, sha256: sha256Hex(readmeBytes) },
          { path: readmePath, bytes: readmeBytes.byteLength, sha256: sha256Hex(readmeBytes) },
        ],
      }) + "\n",
    );
    const dupArchive = createDeterministicTarGz([
      { path: "CORRESPONDING-SOURCE-MANIFEST.json", bytes: dupManifestBytes, mode: 0o644 },
      { path: readmePath, bytes: readmeBytes, mode: 0o644 },
      { path: "packages/awk/HIDDEN.txt", bytes: hiddenBytes, mode: 0o644 },
    ]);
    const dupArchiveSha = sha256Hex(dupArchive);
    const dupFilename = `awk-source-${dupArchiveSha}.tar.gz`;
    const dupCatalog: ProgramReleaseCatalog = {
      ...fixture.catalog,
      families: fixture.catalog.families.map((entry) =>
        entry.name === FAMILY.AWK
          ? {
              ...entry,
              correspondingSource: {
                ...entry.correspondingSource,
                filename: dupFilename,
                bytes: dupArchive.byteLength,
                sha256: dupArchiveSha,
                manifestSha256: sha256Hex(dupManifestBytes),
              },
            }
          : entry,
      ),
    };
    const dupCatalogBytes = Buffer.from(`${JSON.stringify(dupCatalog, null, 2)}\n`, "utf8");
    const dupCatalogSha = sha256Hex(dupCatalogBytes);
    const dupSums = computeReleaseSums(dupCatalog);
    const putStoreBytes = (filename: string, raw: Uint8Array, contentType: string) => {
      const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
      copy.set(raw);
      mockR2.store.set(releaseKey(fixture.tag, filename), {
        bytes: copy,
        contentType,
        cacheControl: immutableCacheControl,
        contentEncoding: null,
        etag: `"${sha256Hex(copy)}"`,
      });
    };
    putStoreBytes(dupFilename, dupArchive, mediaType.gzip);
    putStoreBytes(releaseFiles.sourceSums, Buffer.from(dupSums.sourceSums, "utf8"), mediaType.text);
    putStoreBytes(releaseFiles.manifest, dupCatalogBytes, mediaType.json);
    putStoreBytes(releaseFiles.catalog, dupCatalogBytes, mediaType.json);
    await assert.rejects(
      runFixture({
        releaseId: fixture.tag,
        catalogSha256: dupCatalogSha,
        fetchImpl: createMockPublicEdgeFetch(mockR2.store, { edgeCompressWasm: true }),
      }),
      /duplicate manifest file/,
    );
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
}

interface MockCloudflareState {
  bucketCreated: boolean;
  customDomain: { domain: string; enabled: boolean; minTLS: string } | null;
  corsRules: unknown[];
  routes: { pattern: string; script?: string }[];
  rulesets: Map<
    string,
    { id: string; rules: { id: string; ref?: string; [k: string]: unknown }[] }
  >;
  purges: number;
}

function createStatefulCloudflareMock(
  initialRules?: {
    readonly id: string;
    readonly ref?: string;
    readonly [k: string]: unknown;
  }[],
): { readonly state: MockCloudflareState; readonly fetchImpl: typeof fetch } {
  let nextRuleId = 10;
  const rulesets = new Map<
    string,
    { id: string; rules: { id: string; ref?: string; [k: string]: unknown }[] }
  >();
  if (initialRules) {
    rulesets.set(rulePhase.cache, { id: "rs-cache", rules: initialRules.map((r) => ({ ...r })) });
  }
  const state: MockCloudflareState = {
    bucketCreated: false,
    customDomain: null,
    corsRules: [],
    routes: [],
    rulesets,
    purges: 0,
  };
  const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }));

  const handleRulesetCall = (method: string, path: string, body: unknown): Response | null => {
    const entryMatch = /^\/zones\/zone-1\/rulesets\/phases\/([^/]+)\/entrypoint$/.exec(path);
    if (entryMatch && method === "GET") {
      const existing = state.rulesets.get(entryMatch[1]!);
      return existing ? ok(existing) : new Response("Not Found", { status: 404 });
    }
    if (path === "/zones/zone-1/rulesets" && method === "POST") {
      const payload = body as { phase: string; rules: Record<string, unknown>[] };
      state.rulesets.set(payload.phase, {
        id: `rs-${payload.phase}`,
        rules: payload.rules.map((r) => ({ id: `rule-${nextRuleId++}`, ...r })),
      });
      return ok({});
    }
    const delMatch = /^\/zones\/zone-1\/rulesets\/([^/]+)\/rules\/([^/]+)$/.exec(path);
    if (delMatch && method === "DELETE") {
      for (const rs of state.rulesets.values()) {
        if (rs.id === delMatch[1]) rs.rules = rs.rules.filter((r) => r.id !== delMatch[2]);
      }
      return ok({});
    }
    const addMatch = /^\/zones\/zone-1\/rulesets\/([^/]+)\/rules$/.exec(path);
    if (addMatch && method === "POST") {
      for (const rs of state.rulesets.values()) {
        if (rs.id === addMatch[1]) {
          rs.rules.push({ id: `rule-${nextRuleId++}`, ...(body as Record<string, unknown>) });
        }
      }
      return ok({});
    }
    return null;
  };

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = requestUrl(input).replace("https://api.cloudflare.com/client/v4", "");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

    if (path === "/accounts") return ok([{ id: "acc-1" }]);
    if (path.startsWith("/zones?name=")) return ok([{ id: "zone-1" }]);
    if (path === `/accounts/acc-1/r2/buckets/${registry.bucket}` && method === "GET") {
      return state.bucketCreated
        ? ok({ storage_class: "Standard" })
        : new Response("Not Found", { status: 404 });
    }
    if (path === "/accounts/acc-1/r2/buckets" && method === "POST") {
      state.bucketCreated = true;
      return ok({});
    }
    if (path.endsWith("/domains/custom") && method === "GET") {
      return ok({ domains: state.customDomain ? [state.customDomain] : [] });
    }
    if (path.endsWith("/domains/custom") && method === "POST") {
      state.customDomain = { domain: body.domain, enabled: body.enabled, minTLS: body.minTLS };
      return ok({});
    }
    if (path.endsWith("/cors") && method === "GET") return ok({ rules: state.corsRules });
    if (path.endsWith("/cors") && method === "PUT") {
      state.corsRules = body.rules;
      return ok({});
    }
    if (path === "/zones/zone-1/workers/routes" && method === "GET") return ok(state.routes);
    if (path === "/zones/zone-1/workers/routes" && method === "POST") {
      state.routes.push({ pattern: body.pattern });
      return ok({});
    }
    if (path === "/zones/zone-1/purge_cache" && method === "POST") {
      state.purges += 1;
      return ok({});
    }
    const rulesetResponse = handleRulesetCall(method, path, body);
    if (rulesetResponse) return rulesetResponse;
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  return { state, fetchImpl };
}

async function runHostingReconcileCheck(): Promise<void> {
  const unrelatedRule = {
    id: "user-unrelated-1",
    ref: "custom_other_host_rule",
    action: "skip",
    expression: '(http.host eq "other.waffleos.dev")',
    enabled: true,
  };
  const { state, fetchImpl } = createStatefulCloudflareMock([unrelatedRule]);
  const api = new CloudflareApi("test-token", fetchImpl);

  // Initial check detects drift without mutating or purging.
  const initialDrift = await reconcile(api, hostingMode.check);
  expect(initialDrift.length).toBeGreaterThanOrEqual(5);
  expect(state.purges).toBe(0);

  // Apply reconciles all resources, triggers purge, preserves unrelated rule, and converges to no-op.
  await reconcile(api, hostingMode.apply);
  expect(state.purges).toBe(1);
  expect(state.rulesets.get(rulePhase.cache)?.rules[0]?.ref).toBe("custom_other_host_rule");
  expect(await reconcile(api, hostingMode.check)).toEqual([]);

  // Removing only the script-less route and re-applying must still trigger cache purge.
  state.routes = [];
  expect(await reconcile(api, hostingMode.check)).toHaveLength(1);
  await reconcile(api, hostingMode.apply);
  expect(state.purges).toBe(2);
  expect(await reconcile(api, hostingMode.check)).toEqual([]);

  expect(rulesMatch(zoneRules[rulePhase.cache], zoneRules[rulePhase.cache])).toBe(true);
  expect(rulesMatch([], zoneRules[rulePhase.cache])).toBe(false);
}

describe("program registry contract, publisher, hosting, and anonymous delivery fixture", () => {
  test("maps all waffle-program-release/6 object roles to canonical media types", () => {
    expect(mediaTypeFor("awk.wasm")).toBe(mediaType.wasm);
    expect(mediaTypeFor("awk.wasm.gz")).toBe(mediaType.gzip);
    expect(mediaTypeFor("awk.wasm.br")).toBe(mediaType.brotli);
    expect(mediaTypeFor("python-stdlib.tgz")).toBe(mediaType.gzip);
    expect(mediaTypeFor(`awk-source-${"a".repeat(64)}.tar.gz`)).toBe(mediaType.gzip);
    expect(mediaTypeFor("awk-program.json")).toBe(mediaType.json);
    expect(mediaTypeFor("echo-symbols.json")).toBe(mediaType.json);
    expect(mediaTypeFor("python-build.json")).toBe(mediaType.json);
    expect(mediaTypeFor("program-release.json")).toBe(mediaType.json);
    expect(mediaTypeFor("catalog.json")).toBe(mediaType.json);
    expect(mediaTypeFor("awk-NOTICES.txt")).toBe(mediaType.text);
    expect(mediaTypeFor("SHA256SUMS")).toBe(mediaType.text);
    expect(mediaTypeFor("SOURCE-SHA256SUMS")).toBe(mediaType.text);
    expect(releaseKey("programs-v0.0.1", "catalog.json")).toBe(
      "v1/program-releases/programs-v0.0.1/catalog.json",
    );
    expect(immutableCacheControl).toBe("public, max-age=31536000, immutable");
  });

  test(
    "enforces upload order, identical retry, 412 conflict, and identity readback",
    runPublishOrderAndRetryChecks,
  );
  test(
    "stops on partial upload failure and rejects stored Content-Encoding on readback",
    runPartialUploadAndStoredEncodingChecks,
  );
  test(
    "rejects dry-run, subset, bad sums, and mismatched catalog pin before first PUT",
    runPlanRejectionChecks,
  );
  test(
    "verifies anonymous edge readback, companion decoding, and edge vs stored compression",
    runAnonymousFixtureReadbackChecks,
  );
  test(
    "detects Cloudflare hosting drift and validates zone rule matching",
    runHostingReconcileCheck,
  );
});
