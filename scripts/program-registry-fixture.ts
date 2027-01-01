/**
 * Anonymous post-publish delivery verification fixture for `waffle-program-release/6`.
 *
 * Reads the public custom domain (or a fixture origin in tests) with an `Origin` header,
 * verifying the catalog digest BEFORE parsing, every payload artifact and companion decoding
 * (`.wasm.gz` and `.wasm.br`), every corresponding-source archive binding, both checksum files,
 * CORS/CORP headers, 304 conditional reads, and 404 no-store misses.
 *
 * Distinguishes stored object metadata from benign Cloudflare edge wire compression:
 * - On `HEAD` and `Accept-Encoding: identity`: requires `content-encoding === null` on EVERY object.
 * - On `Accept-Encoding: gzip, br`: strictly requires `content-encoding === null` on precompressed
 *   media types (`application/gzip`, `application/octet-stream`), while allowing benign edge
 *   compression (`br`, `gzip`, or `null`) on raw `application/wasm` with exact decoded verification.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { readDeterministicTarGzEntries } from "@waffle-os/runtime/tooling";
import { parseStrictJson } from "../tools/json-strict.ts";
import {
  RELEASE_SCHEMA_VERSION,
  requiredTargetsForFamily,
  SOURCE_RECEIPT_SCHEMA,
  validateReleaseCatalog,
  type ProgramReleaseCatalog,
  type ReleaseWasmFile,
} from "../tools/release-schema.ts";
import {
  catalogByteLimit,
  computeReleaseSums,
  errorCacheControl,
  immutableCacheControl,
  mediaType,
  mediaTypeFor,
  precompressedMediaTypes,
  registry,
  registryOrigin,
  releaseFiles,
} from "./program-registry.ts";
import { readResponseBytesBounded } from "./program-registry-consumer-client.ts";

const FIXTURE_ORIGIN = "https://fixture.invalid";
const REQUEST_TIMEOUT_MS = 300_000;
const WARM_ATTEMPTS = 4;
const CACHEABLE_BYTES = 512 * 1024 * 1024;
const SOURCE_MANIFEST_FILENAME = "CORRESPONDING-SOURCE-MANIFEST.json";

export const cacheStatus = { hit: "HIT" } as const;
const HTTP_STATUS = { ok: 200, notModified: 304, notFound: 404 } as const;
const READ_KIND = {
  first: "first",
  warm: "warm",
  head: "head",
  identity: "identity",
} as const;

const BENIGN_WASM_EDGE_ENCODINGS = new Set<string | null>([null, "gzip", "br"]);

const REPORTED_HEADERS = [
  "content-type",
  "content-length",
  "content-encoding",
  "cache-control",
  "access-control-allow-origin",
  "cross-origin-resource-policy",
  "cf-cache-status",
  "etag",
  "age",
] as const;

export interface Observation {
  readonly url: string;
  readonly method: string;
  readonly read?: string;
  readonly status: number;
  readonly sha256: string;
  readonly bytes: number;
  readonly headers: Readonly<Record<string, string | null>>;
}

export interface FixtureOptions {
  readonly releaseId: string;
  /** Independently pinned SHA-256 of `catalog.json` (never derived from the network). */
  readonly catalogSha256: string;
  /** Optional override origin for local/mock verification (defaults to `https://packages.waffleos.dev`). */
  readonly origin?: string;
  /** Skip waiting for `cf-cache-status: HIT` (used only against local mock servers without Cloudflare edge). */
  readonly skipEdgeHit?: boolean;
  /** Allow subset catalogs in fixture unit tests (live releases require the complete inventory). */
  readonly allowSubset?: boolean;
  readonly fetchImpl?: typeof fetch;
}

export interface FixtureReport {
  readonly schema: "waffle-registry-readback/1";
  readonly releaseId: string;
  readonly baseUrl: string;
  readonly catalogUrl: string;
  readonly catalogSha256: string;
  readonly verifiedObjects: number;
  readonly verifiedCompanions: number;
  readonly verifiedSources: number;
  readonly observations: readonly Observation[];
}

function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function observe(
  url: string,
  fetchImpl: typeof fetch,
  init: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly maxBytes?: number;
  } = {},
): Promise<{ readonly observation: Observation; readonly body: Uint8Array }> {
  const method = init.method ?? "GET";
  const response = await fetchImpl(url, {
    method,
    headers: { origin: FIXTURE_ORIGIN, "accept-encoding": "gzip, br", ...init.headers },
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let body: Uint8Array;
  if (method === "HEAD" || response.status === HTTP_STATUS.notModified) {
    await response.body?.cancel().catch(() => {});
    body = new Uint8Array(0);
  } else if (init.maxBytes !== undefined) {
    body = await readResponseBytesBounded(response, init.maxBytes, url);
  } else {
    body = new Uint8Array(await response.arrayBuffer());
  }
  const headers = Object.fromEntries(
    REPORTED_HEADERS.map((name) => [name, response.headers.get(name)]),
  );
  return {
    observation: {
      url,
      method,
      status: response.status,
      sha256: sha256Hex(body),
      bytes: body.byteLength,
      headers,
    },
    body,
  };
}

function assertPublicHeaders(seen: Observation): void {
  assert.equal(seen.headers["access-control-allow-origin"], "*", `${seen.url}: ACAO`);
  assert.equal(seen.headers["cross-origin-resource-policy"], "cross-origin", `${seen.url}: CORP`);
}

interface ExpectedObject {
  readonly url: string;
  readonly sha256: string;
  readonly bytes?: number;
  readonly contentType: string;
  readonly maxBytes?: number;
}

function assertContentEncodingPolicy(
  seen: Observation,
  expected: ExpectedObject,
  label: string,
): void {
  const encoding = seen.headers["content-encoding"] ?? null;
  if (seen.read === READ_KIND.head || seen.read === READ_KIND.identity) {
    assert.equal(
      encoding,
      null,
      `${label}: stored metadata must not set content-encoding (got ${String(encoding)})`,
    );
    return;
  }
  if (precompressedMediaTypes.has(expected.contentType)) {
    assert.equal(
      encoding,
      null,
      `${label}: precompressed type ${expected.contentType} must not be double-compressed (got ${String(encoding)})`,
    );
    return;
  }
  if (expected.contentType === mediaType.wasm) {
    assert.ok(
      BENIGN_WASM_EDGE_ENCODINGS.has(encoding),
      `${label}: unexpected edge content-encoding for raw wasm: ${String(encoding)}`,
    );
  }
}

function assertImmutableObservation(seen: Observation, expected: ExpectedObject): void {
  const label = `${expected.url} (${seen.read ?? seen.method})`;
  assert.equal(seen.status, HTTP_STATUS.ok, `${label}: status`);
  assert.equal(seen.headers["content-type"], expected.contentType, `${label}: content-type`);
  assert.equal(seen.headers["cache-control"], immutableCacheControl, `${label}: cache-control`);
  assertPublicHeaders(seen);
  assertContentEncodingPolicy(seen, expected, label);
  if (seen.method === "HEAD") return;
  assert.equal(seen.sha256, expected.sha256, `${label}: digest mismatch`);
  if (expected.bytes !== undefined) {
    assert.equal(seen.bytes, expected.bytes, `${label}: size mismatch`);
  }
}

async function verifyImmutableObject(
  expected: ExpectedObject,
  fetchImpl: typeof fetch,
  skipEdgeHit: boolean,
  report: Observation[],
): Promise<Uint8Array> {
  const cold = await observe(expected.url, fetchImpl, { maxBytes: expected.maxBytes });
  const coldSeen: Observation = { ...cold.observation, read: READ_KIND.first };
  report.push(coldSeen);
  assertImmutableObservation(coldSeen, expected);

  const head = await observe(expected.url, fetchImpl, {
    method: "HEAD",
    headers: { "accept-encoding": "identity" },
  });
  const headSeen: Observation = { ...head.observation, read: READ_KIND.head };
  report.push(headSeen);
  assertImmutableObservation(headSeen, expected);

  const identity = await observe(expected.url, fetchImpl, {
    headers: { "accept-encoding": "identity" },
    maxBytes: expected.maxBytes,
  });
  const identitySeen: Observation = { ...identity.observation, read: READ_KIND.identity };
  report.push(identitySeen);
  assertImmutableObservation(identitySeen, expected);

  if (skipEdgeHit || coldSeen.bytes > CACHEABLE_BYTES) return cold.body;
  for (let attempt = 1; attempt <= WARM_ATTEMPTS; attempt += 1) {
    const warm = await observe(expected.url, fetchImpl, { maxBytes: expected.maxBytes });
    const warmSeen: Observation = { ...warm.observation, read: READ_KIND.warm };
    report.push(warmSeen);
    assertImmutableObservation(warmSeen, expected);
    if (warmSeen.headers["cf-cache-status"] === cacheStatus.hit) return cold.body;
  }
  throw new Error(`${expected.url}: never served from the edge cache (cf-cache-status: HIT)`);
}

async function verifyNotModified(
  url: string,
  etag: string | null,
  fetchImpl: typeof fetch,
  report: Observation[],
): Promise<void> {
  assert.ok(etag, `${url}: missing ETag for conditional 304 check`);
  const { observation } = await observe(url, fetchImpl, {
    headers: { "if-none-match": etag },
  });
  report.push(observation);
  assert.equal(observation.status, HTTP_STATUS.notModified, `${url}: conditional status`);
  assertPublicHeaders(observation);
  assert.equal(observation.headers["cache-control"], immutableCacheControl, `${url}: 304 cache`);
}

async function verifyMissingNotStored(
  url: string,
  fetchImpl: typeof fetch,
  report: Observation[],
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { observation } = await observe(url, fetchImpl);
    report.push(observation);
    assert.equal(observation.status, HTTP_STATUS.notFound, `${url}: missing status`);
    assert.ok(observation.bytes > 0, `${url}: 404 has no diagnostic body`);
    assert.equal(observation.headers["cache-control"], errorCacheControl, `${url}: error cache`);
    assert.notEqual(observation.headers["cf-cache-status"], cacheStatus.hit, `${url}: cached 404`);
    assertPublicHeaders(observation);
  }
}

function verifyCompanionDecoding(
  catalog: ProgramReleaseCatalog,
  downloadedByFilename: ReadonlyMap<string, Uint8Array>,
): number {
  let verifiedCompanions = 0;
  for (const family of catalog.families) {
    const files = family.programs.flatMap((program) =>
      [program as ReleaseWasmFile].concat(program.copies),
    );
    for (const { wasm, gzip, brotli } of files) {
      const rawBytes = downloadedByFilename.get(wasm);
      const gzipBytes = downloadedByFilename.get(gzip);
      const brotliBytes = downloadedByFilename.get(brotli);
      assert.ok(rawBytes, `Missing downloaded raw wasm ${wasm}`);
      assert.ok(gzipBytes, `Missing downloaded gzip companion ${gzip}`);
      assert.ok(brotliBytes, `Missing downloaded brotli companion ${brotli}`);
      const gunzipped = gunzipSync(gzipBytes, { maxOutputLength: rawBytes.byteLength });
      assert.equal(
        Buffer.compare(gunzipped, rawBytes),
        0,
        `${gzip}: decompressed bytes disagree with ${wasm}`,
      );
      const unbrotlied = brotliDecompressSync(brotliBytes, {
        maxOutputLength: rawBytes.byteLength,
      });
      assert.equal(
        Buffer.compare(unbrotlied, rawBytes),
        0,
        `${brotli}: decompressed bytes disagree with ${wasm}`,
      );
      verifiedCompanions += 2;
    }
  }
  return verifiedCompanions;
}

function verifyCorrespondingSourceBinding(
  catalog: ProgramReleaseCatalog,
  family: ProgramReleaseCatalog["families"][number],
  archiveBytes: Uint8Array,
): void {
  const source = family.correspondingSource;
  const parsed = readDeterministicTarGzEntries(archiveBytes, source.filename, false);
  assert.equal(parsed.symlinks.size, 0, `${source.filename}: contains unexpected symlinks`);
  const manifestBytes = parsed.files.get(SOURCE_MANIFEST_FILENAME);
  assert.ok(manifestBytes, `${source.filename}: missing ${SOURCE_MANIFEST_FILENAME}`);
  assert.equal(
    sha256Hex(manifestBytes),
    source.manifestSha256,
    `${source.filename}: embedded manifest sha256 disagrees with catalog receipt`,
  );
  const manifest = parseStrictJson(manifestBytes.toString("utf8")) as {
    readonly schema?: unknown;
    readonly family?: unknown;
    readonly sourceCommit?: unknown;
    readonly sourceTree?: unknown;
    readonly kernelCommit?: unknown;
    readonly runtimeVersion?: unknown;
    readonly runtimeSha256?: unknown;
    readonly wafflifyTag?: unknown;
    readonly wafflifySha256?: unknown;
    readonly targets?: unknown;
    readonly spdxSha256?: unknown;
    readonly spdx?: unknown;
    readonly files?: readonly {
      readonly path?: unknown;
      readonly bytes?: unknown;
      readonly sha256?: unknown;
    }[];
    readonly publicArtifacts?: readonly {
      readonly filename: string;
      readonly bytes: number;
      readonly sha256: string;
      readonly mediaType: string;
    }[];
  };
  assert.equal(manifest.schema, SOURCE_RECEIPT_SCHEMA, `${source.filename}: manifest schema`);
  assert.equal(manifest.family, family.name, `${source.filename}: manifest family`);
  assert.equal(
    manifest.sourceCommit,
    catalog.sourceCommit,
    `${source.filename}: manifest sourceCommit`,
  );
  assert.equal(
    typeof manifest.sourceTree === "string" && /^[0-9a-f]{40}$/.test(manifest.sourceTree),
    true,
    `${source.filename}: sourceTree`,
  );
  assert.equal(
    manifest.kernelCommit,
    catalog.runtime.commit,
    `${source.filename}: manifest kernelCommit`,
  );
  assert.equal(
    manifest.runtimeVersion,
    catalog.runtime.version,
    `${source.filename}: manifest runtimeVersion`,
  );
  assert.equal(
    manifest.runtimeSha256,
    catalog.runtime.sha256,
    `${source.filename}: manifest runtimeSha256`,
  );
  assert.equal(
    manifest.wafflifyTag,
    catalog.wafflify.tag,
    `${source.filename}: manifest wafflifyTag`,
  );
  assert.equal(
    manifest.wafflifySha256,
    catalog.wafflify.archive.sha256,
    `${source.filename}: manifest wafflifySha256`,
  );
  assert.ok(Array.isArray(manifest.targets), `${source.filename}: manifest targets missing`);
  assert.deepEqual(
    Array.from(manifest.targets),
    Array.from(requiredTargetsForFamily(family.name)),
    `${source.filename}: manifest targets disagree with canonical targets`,
  );
  assert.ok(
    manifest.spdx !== undefined && typeof manifest.spdx === "object" && manifest.spdx !== null,
    `${source.filename}: manifest missing embedded spdx object`,
  );
  assert.equal(
    sha256Hex(JSON.stringify(manifest.spdx)),
    manifest.spdxSha256,
    `${source.filename}: manifest embedded spdx digest disagrees with manifest.spdxSha256`,
  );
  assert.deepEqual(
    manifest.spdx,
    family.spdx,
    `${source.filename}: manifest embedded spdx disagrees with catalog family.spdx`,
  );
  assert.equal(
    manifest.spdxSha256,
    sha256Hex(JSON.stringify(family.spdx)),
    `${source.filename}: manifest spdxSha256`,
  );
  assert.ok(
    Array.isArray(manifest.files) && manifest.files.length > 0,
    `${source.filename}: manifest missing files inventory`,
  );
  const declaredPaths: string[] = [];
  const seenDeclared = new Set<string>();
  for (const record of manifest.files) {
    assert.equal(typeof record.path, "string", `${source.filename}: invalid manifest file path`);
    const relPath = record.path as string;
    assert.ok(!seenDeclared.has(relPath), `${source.filename}: duplicate manifest file ${relPath}`);
    seenDeclared.add(relPath);
    declaredPaths.push(relPath);
    const archivedBytes = parsed.files.get(relPath);
    assert.ok(archivedBytes, `${source.filename}: archive missing declared file ${relPath}`);
    assert.equal(
      archivedBytes.byteLength,
      record.bytes,
      `${source.filename}: archived file length mismatch for ${relPath}`,
    );
    assert.equal(
      sha256Hex(archivedBytes),
      record.sha256,
      `${source.filename}: archived file sha256 mismatch for ${relPath}`,
    );
  }
  const actualArchivePaths = Array.from(parsed.files.keys()).filter(
    (entryPath) => entryPath !== SOURCE_MANIFEST_FILENAME,
  );
  actualArchivePaths.sort();
  assert.deepEqual(
    declaredPaths.toSorted(),
    actualArchivePaths,
    `${source.filename}: archive file inventory disagrees with manifest.files`,
  );
  const expectedPublic = family.artifacts
    .toSorted((left, right) => left.filename.localeCompare(right.filename))
    .map((item) => ({
      filename: item.filename,
      bytes: item.bytes,
      sha256: item.sha256,
      mediaType: item.mediaType,
    }));
  const actualPublic = (manifest.publicArtifacts ?? [])
    .toSorted((left, right) => left.filename.localeCompare(right.filename))
    .map((item) => ({
      filename: item.filename,
      bytes: item.bytes,
      sha256: item.sha256,
      mediaType: item.mediaType,
    }));
  assert.deepEqual(
    actualPublic,
    expectedPublic,
    `${source.filename}: manifest publicArtifacts disagrees with catalog`,
  );
}

export async function runFixture(options: FixtureOptions): Promise<FixtureReport> {
  assert.match(options.catalogSha256, /^[0-9a-f]{64}$/, "Pin catalog with --catalog-sha256");
  const origin = (options.origin ?? registryOrigin).replace(/\/+$/, "");
  const baseUrl = `${origin}${registry.releasePrefix}${options.releaseId}/`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const skipEdgeHit = options.skipEdgeHit ?? false;
  const report: Observation[] = [];

  const catalogUrl = `${baseUrl}${releaseFiles.catalog}`;
  const catalogBytes = await verifyImmutableObject(
    {
      url: catalogUrl,
      sha256: options.catalogSha256,
      contentType: mediaType.json,
      maxBytes: catalogByteLimit,
    },
    fetchImpl,
    skipEdgeHit,
    report,
  );
  await verifyImmutableObject(
    {
      url: `${baseUrl}${releaseFiles.manifest}`,
      sha256: options.catalogSha256,
      contentType: mediaType.json,
      maxBytes: catalogByteLimit,
    },
    fetchImpl,
    skipEdgeHit,
    report,
  );

  const catalog = validateReleaseCatalog(parseStrictJson(new TextDecoder().decode(catalogBytes)), {
    requireFullSet: !(options.allowSubset ?? false),
  });
  assert.equal(catalog.schema, RELEASE_SCHEMA_VERSION, "Catalog schema mismatch");
  assert.equal(catalog.tag, options.releaseId, "Catalog tag disagrees with releaseId");
  if (origin === registryOrigin) {
    assert.equal(catalog.assetBase, baseUrl, "Catalog assetBase mismatch");
  }

  const downloadedByFilename = new Map<string, Uint8Array>();
  let verifiedObjects = 2;
  let verifiedSources = 0;

  for (const family of catalog.families) {
    for (const artifact of family.artifacts) {
      const bytes = await verifyImmutableObject(
        {
          url: `${baseUrl}${artifact.filename}`,
          sha256: artifact.sha256,
          bytes: artifact.bytes,
          contentType: artifact.mediaType,
        },
        fetchImpl,
        skipEdgeHit,
        report,
      );
      downloadedByFilename.set(artifact.filename, bytes);
      verifiedObjects += 1;
    }
    const source = family.correspondingSource;
    const sourceBytes = await verifyImmutableObject(
      {
        url: `${baseUrl}${source.filename}`,
        sha256: source.sha256,
        bytes: source.bytes,
        contentType: mediaType.gzip,
      },
      fetchImpl,
      skipEdgeHit,
      report,
    );
    verifyCorrespondingSourceBinding(catalog, family, sourceBytes);
    verifiedObjects += 1;
    verifiedSources += 1;
  }

  const verifiedCompanions = verifyCompanionDecoding(catalog, downloadedByFilename);

  const { sums, sourceSums } = computeReleaseSums(catalog);
  for (const [filename, expectedText] of [
    [releaseFiles.sums, sums],
    [releaseFiles.sourceSums, sourceSums],
  ] as const) {
    await verifyImmutableObject(
      {
        url: `${baseUrl}${filename}`,
        sha256: sha256Hex(expectedText),
        bytes: Buffer.byteLength(expectedText, "utf8"),
        contentType: mediaTypeFor(filename),
      },
      fetchImpl,
      skipEdgeHit,
      report,
    );
    verifiedObjects += 1;
  }

  const etag = report.find((seen) => seen.url === catalogUrl)?.headers.etag ?? null;
  await verifyNotModified(catalogUrl, etag, fetchImpl, report);
  await verifyMissingNotStored(`${baseUrl}missing-${randomUUID()}.wasm`, fetchImpl, report);
  await verifyMissingNotStored(`${origin}/v1/missing-${randomUUID()}`, fetchImpl, report);

  return {
    schema: "waffle-registry-readback/1",
    releaseId: options.releaseId,
    baseUrl,
    catalogUrl,
    catalogSha256: options.catalogSha256,
    verifiedObjects,
    verifiedCompanions,
    verifiedSources,
    observations: report,
  };
}

const USAGE = `Usage: bun scripts/program-registry-fixture.ts RELEASE_ID --catalog-sha256 HEX [--origin URL] [--skip-edge-hit] [--output FILE]`;

async function main(argv: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: Array.from(argv),
    allowPositionals: true,
    options: {
      "catalog-sha256": { type: "string" },
      origin: { type: "string" },
      "skip-edge-hit": { type: "boolean", default: false },
      output: { type: "string" },
    },
  });
  const releaseId = positionals[0];
  const catalogSha256 = values["catalog-sha256"];
  assert.ok(releaseId && catalogSha256 && positionals.length === 1, USAGE);
  const report = await runFixture({
    releaseId,
    catalogSha256,
    origin: values.origin,
    skipEdgeHit: values["skip-edge-hit"],
  });
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (values.output) {
    const outPath = resolve(values.output);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, serialized);
  }
  process.stdout.write(serialized);
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url;

if (isEntrypoint) {
  await main(process.argv.slice(2));
}
