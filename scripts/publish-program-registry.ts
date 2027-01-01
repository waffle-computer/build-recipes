/**
 * Publishes a qualified `waffle-program-release/6` static-origin release to Cloudflare R2.
 *
 * Every object is write-once: uploads send `If-None-Match: *`, an existing key is accepted as an
 * idempotent retry only when its bytes, Content-Type, Cache-Control, and absent Content-Encoding
 * all match, and any conflict stops publication immediately without overwriting or deleting.
 *
 * Upload order: payloads -> corresponding sources -> SHA256SUMS & SOURCE-SHA256SUMS ->
 * program-release.json -> catalog.json (sole public completion marker).
 *
 * Every uploaded or retried object is read back through the signed origin API with
 * `Accept-Encoding: identity` alongside `HEAD` to verify zero stored `Content-Encoding` metadata.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { AwsClient } from "aws4fetch";
import { parseStrictJson } from "../tools/json-strict.ts";
import {
  RELEASE_OPERATIONS,
  RELEASE_SCHEMA_VERSION,
  TAG_STATES,
  validateReleaseCatalog,
  type ProgramReleaseCatalog,
} from "../tools/release-schema.ts";
import { assertNoSymlinkPath } from "../tools/runtime-bootstrap.ts";
import { expectedRuntimeTarballUrl } from "../tools/sdk-lock.ts";
import {
  catalogByteLimit,
  computeReleaseSums,
  immutableCacheControl,
  mediaTypeFor,
  programReleaseOrigin,
  registry,
  releaseFiles,
  releaseKey,
} from "./program-registry.ts";

const REQUEST_TIMEOUT_MS = 300_000;
const HTTP_STATUS = {
  OK: 200,
  PRECONDITION_FAILED: 412,
} as const;

export const uploadOutcome = {
  created: "created",
  identical: "identical",
} as const;

export type UploadOutcome = (typeof uploadOutcome)[keyof typeof uploadOutcome];

export interface RegistryObject {
  readonly key: string;
  readonly filename: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly sha256: string;
  readonly contentType: string;
}

export interface OriginApi {
  /** Bucket endpoint, such as `https://<account>.r2.cloudflarestorage.com/<bucket>`. */
  readonly endpoint: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly fetch?: typeof fetch;
}

export interface PublishObjectReceipt {
  readonly key: string;
  readonly filename: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly contentType: string;
  readonly outcome: UploadOutcome;
}

export interface PublishReceipt {
  readonly schema: "waffle-program-publish/1";
  readonly releaseId: string;
  readonly baseUrl: string;
  readonly catalogUrl: string;
  readonly catalogSha256: string;
  readonly runtimeVersion: string;
  readonly runtimeCommit: string;
  readonly sourceCommit: string;
  readonly objects: readonly PublishObjectReceipt[];
}

export interface ReleasePlan {
  readonly releaseId: string;
  readonly catalog: ProgramReleaseCatalog;
  readonly catalogSha256: string;
  readonly objects: readonly RegistryObject[];
}

export interface PlanReleaseOptions {
  readonly expectedCatalogSha256?: string;
}

function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function toArrayBufferBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
  copy.set(input);
  return copy;
}

function readConfinedAsset(assetsDir: string, filename: string): Uint8Array<ArrayBuffer> {
  const resolvedRoot = resolve(assetsDir);
  const fullPath = resolve(resolvedRoot, filename);
  assert.ok(fullPath.startsWith(`${resolvedRoot}/`), `Asset path escapes directory: ${filename}`);
  assertNoSymlinkPath(fullPath, resolvedRoot);
  assert.ok(existsSync(fullPath), `Missing release asset on disk: ${filename}`);
  assert.ok(lstatSync(fullPath).isFile(), `Release asset must be a regular file: ${filename}`);
  const bytes = readFileSync(fullPath);
  assert.ok(bytes.byteLength > 0, `Release asset is empty: ${filename}`);
  return toArrayBufferBytes(bytes);
}

function makeRegistryObject(
  releaseId: string,
  filename: string,
  bytes: Uint8Array<ArrayBuffer>,
): RegistryObject {
  return {
    key: releaseKey(releaseId, filename),
    filename,
    bytes,
    sha256: sha256Hex(bytes),
    contentType: mediaTypeFor(filename),
  };
}

function assertObjectMatchesDeclared(
  object: RegistryObject,
  expectedSha256: string,
  expectedBytes?: number,
  expectedMediaType?: string,
): void {
  assert.equal(
    object.sha256,
    expectedSha256,
    `${object.filename}: bytes on disk differ from release manifest`,
  );
  if (expectedBytes !== undefined) {
    assert.equal(
      object.bytes.byteLength,
      expectedBytes,
      `${object.filename}: byte length mismatch`,
    );
  }
  if (expectedMediaType !== undefined) {
    assert.equal(object.contentType, expectedMediaType, `${object.filename}: media type mismatch`);
  }
}

function collectFamilyPayloadObjects(
  assetsDir: string,
  releaseId: string,
  catalog: ProgramReleaseCatalog,
): RegistryObject[] {
  const artifacts = catalog.families
    .flatMap((family) => family.artifacts)
    .toSorted((left, right) => left.filename.localeCompare(right.filename));
  return artifacts.map((artifact) => {
    const object = makeRegistryObject(
      releaseId,
      artifact.filename,
      readConfinedAsset(assetsDir, artifact.filename),
    );
    assertObjectMatchesDeclared(object, artifact.sha256, artifact.bytes, artifact.mediaType);
    return object;
  });
}

function collectFamilySourceObjects(
  assetsDir: string,
  releaseId: string,
  catalog: ProgramReleaseCatalog,
): RegistryObject[] {
  const sources = catalog.families
    .map((family) => family.correspondingSource)
    .toSorted((left, right) => left.filename.localeCompare(right.filename));
  return sources.map((source) => {
    const object = makeRegistryObject(
      releaseId,
      source.filename,
      readConfinedAsset(assetsDir, source.filename),
    );
    assertObjectMatchesDeclared(object, source.sha256, source.bytes);
    return object;
  });
}

/**
 * Validate an assembled `waffle-program-release/6` directory and return its ordered publication
 * plan: payloads -> sources -> sums -> program-release.json -> catalog.json.
 * Refuses dry-run, dirty, untagged, incomplete-inventory, or mismatched-digest directories.
 */
export function planRelease(assetsDir: string, options: PlanReleaseOptions = {}): ReleasePlan {
  const manifestBytes = readConfinedAsset(assetsDir, releaseFiles.manifest);
  const catalogBytes = readConfinedAsset(assetsDir, releaseFiles.catalog);
  assert.ok(
    manifestBytes.byteLength <= catalogByteLimit,
    `Catalog exceeds ${catalogByteLimit} byte consumer read bound`,
  );
  assert.equal(
    Buffer.compare(manifestBytes, catalogBytes),
    0,
    `${releaseFiles.catalog} and ${releaseFiles.manifest} must be byte-identical`,
  );
  const catalogSha256 = sha256Hex(catalogBytes);
  if (options.expectedCatalogSha256 !== undefined) {
    assert.equal(
      catalogSha256,
      options.expectedCatalogSha256,
      `catalog.json sha256 ${catalogSha256} !== expected ${options.expectedCatalogSha256}`,
    );
  }

  const parsed = parseStrictJson(new TextDecoder().decode(catalogBytes));
  const catalog = validateReleaseCatalog(parsed, { requireFullSet: true });
  assert.equal(catalog.schema, RELEASE_SCHEMA_VERSION, "Unsupported release catalog schema");
  assert.equal(
    catalog.operation,
    RELEASE_OPERATIONS.publish,
    "Only publish releases can be uploaded",
  );
  assert.equal(catalog.dirty, false, "Refusing a dirty release");
  assert.equal(catalog.tagState, TAG_STATES.cleanAnnotated, "Refusing an untagged release");
  assert.equal(
    (catalog.licenseGate as { readonly passed?: unknown }).passed,
    true,
    "Refusing a release without a verified license gate",
  );
  assert.equal(
    catalog.runtime.url,
    expectedRuntimeTarballUrl(catalog.runtime.version),
    "Runtime tarball URL mismatch",
  );

  const releaseId = catalog.tag;
  const expectedBase = `${programReleaseOrigin}/${releaseId}/`;
  assert.equal(catalog.assetBase, expectedBase, `Release was not assembled for ${expectedBase}`);

  const payloadObjects = collectFamilyPayloadObjects(assetsDir, releaseId, catalog);
  const sourceObjects = collectFamilySourceObjects(assetsDir, releaseId, catalog);

  const expectedSums = computeReleaseSums(catalog);
  const sumsObj = makeRegistryObject(
    releaseId,
    releaseFiles.sums,
    readConfinedAsset(assetsDir, releaseFiles.sums),
  );
  assertObjectMatchesDeclared(sumsObj, sha256Hex(expectedSums.sums));
  const sourceSumsObj = makeRegistryObject(
    releaseId,
    releaseFiles.sourceSums,
    readConfinedAsset(assetsDir, releaseFiles.sourceSums),
  );
  assertObjectMatchesDeclared(sourceSumsObj, sha256Hex(expectedSums.sourceSums));

  const manifestObj = makeRegistryObject(releaseId, releaseFiles.manifest, manifestBytes);
  const catalogObj = makeRegistryObject(releaseId, releaseFiles.catalog, catalogBytes);

  const objects = payloadObjects.concat(sourceObjects, [
    sumsObj,
    sourceSumsObj,
    manifestObj,
    catalogObj,
  ]);
  assert.equal(
    new Set(objects.map((entry) => entry.key)).size,
    objects.length,
    "Duplicate registry key in publication plan",
  );
  assert.equal(
    objects.at(-1)?.filename,
    releaseFiles.catalog,
    "catalog.json must be the final uploaded object",
  );
  return { releaseId, catalog, catalogSha256, objects };
}

/** Signed access to the R2 bucket through the S3-compatible API. */
export class RegistryOrigin {
  readonly #client: AwsClient;
  readonly #endpoint: string;
  readonly #fetchImpl: typeof fetch;

  constructor(api: OriginApi) {
    this.#client = new AwsClient({
      accessKeyId: api.accessKeyId,
      secretAccessKey: api.secretAccessKey,
      service: "s3",
      region: "auto",
    });
    this.#endpoint = api.endpoint.replace(/\/+$/, "");
    this.#fetchImpl = api.fetch ?? fetch;
  }

  async request(key: string, init: RequestInit): Promise<Response> {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signed = await this.#client.sign(`${this.#endpoint}/${key}`, { ...init, signal });
    return this.#fetchImpl(signed);
  }

  async delete(key: string): Promise<void> {
    const response = await this.request(key, { method: "DELETE" });
    assert.ok(response.ok, `${key}: delete failed with HTTP ${response.status}`);
  }

  async head(key: string): Promise<Response> {
    return this.request(key, {
      method: "HEAD",
      headers: { "accept-encoding": "identity" },
    });
  }

  async getIdentity(
    key: string,
  ): Promise<{ readonly response: Response; readonly bytes: Uint8Array }> {
    const response = await this.request(key, {
      method: "GET",
      headers: { "accept-encoding": "identity" },
    });
    return { response, bytes: new Uint8Array(await response.arrayBuffer()) };
  }
}

function assertSignedMetadata(response: Response, object: RegistryObject, method: string): void {
  assert.equal(
    response.status,
    HTTP_STATUS.OK,
    `${object.key}: signed ${method} returned HTTP ${response.status}`,
  );
  assert.equal(
    response.headers.get("content-type"),
    object.contentType,
    `${object.key}: signed ${method} content-type mismatch`,
  );
  assert.equal(
    response.headers.get("cache-control"),
    immutableCacheControl,
    `${object.key}: signed ${method} cache-control mismatch`,
  );
  assert.equal(
    response.headers.get("content-encoding"),
    null,
    `${object.key}: signed ${method} must not carry stored content-encoding`,
  );
}

/**
 * Signed origin readback after every write or idempotent retry.
 * Sends both `GET` and `HEAD` with `Accept-Encoding: identity`, verifying status, exact byte
 * length, SHA-256, Content-Type, immutable Cache-Control, and `content-encoding === null` on
 * every object (including `application/wasm`, `application/gzip`, and `application/octet-stream`).
 */
export async function readBack(origin: RegistryOrigin, object: RegistryObject): Promise<void> {
  const { response: getResponse, bytes } = await origin.getIdentity(object.key);
  assertSignedMetadata(getResponse, object, "GET");
  assert.equal(
    bytes.byteLength,
    object.bytes.byteLength,
    `${object.key}: signed readback byte length mismatch`,
  );
  assert.equal(sha256Hex(bytes), object.sha256, `${object.key}: signed readback sha256 mismatch`);

  const headResponse = await origin.head(object.key);
  assertSignedMetadata(headResponse, object, "HEAD");
  const headLength = headResponse.headers.get("content-length");
  if (headLength !== null) {
    assert.equal(
      Number(headLength),
      object.bytes.byteLength,
      `${object.key}: signed HEAD content-length mismatch`,
    );
  }
}

/**
 * Upload one object with `If-None-Match: *`. On HTTP 412, accept only when the existing object
 * has identical bytes AND identical metadata (`Content-Type`, `Cache-Control`, absent
 * `Content-Encoding`). Never overwrite or delete a conflict.
 */
export async function uploadOnce(
  origin: RegistryOrigin,
  object: RegistryObject,
): Promise<UploadOutcome> {
  const response = await origin.request(object.key, {
    method: "PUT",
    body: object.bytes,
    headers: {
      "content-type": object.contentType,
      "cache-control": immutableCacheControl,
      "if-none-match": "*",
    },
  });
  if (response.status === HTTP_STATUS.OK) return uploadOutcome.created;
  const bodyText = await response.text();
  const code = /<Code>([A-Za-z]+)<\/Code>/.exec(bodyText)?.[1] ?? "unknown";
  const detail = `${code}, request ${response.headers.get("x-amz-request-id") ?? "unknown"}`;
  assert.equal(
    response.status,
    HTTP_STATUS.PRECONDITION_FAILED,
    `${object.key}: upload failed with HTTP ${response.status}: ${detail}`,
  );
  const existing = await origin.getIdentity(object.key);
  assert.equal(
    existing.response.status,
    HTTP_STATUS.OK,
    `${object.key}: existing object unreadable after 412`,
  );
  assert.equal(
    existing.bytes.byteLength,
    object.bytes.byteLength,
    `${object.key} already exists with different bytes; publish a new release tag`,
  );
  assert.equal(
    sha256Hex(existing.bytes),
    object.sha256,
    `${object.key} already exists with different bytes; publish a new release tag`,
  );
  assertSignedMetadata(existing.response, object, "GET");
  const existingHead = await origin.head(object.key);
  assertSignedMetadata(existingHead, object, "HEAD");
  return uploadOutcome.identical;
}

/** Verify the catalog's runtime tarball is already public on npm with the exact recorded bytes. */
async function assertPublishedRuntime(
  runtime: ProgramReleaseCatalog["runtime"],
  fetchImpl: typeof fetch,
): Promise<void> {
  const response = await fetchImpl(runtime.url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  assert.equal(
    response.status,
    HTTP_STATUS.OK,
    `Runtime is not published at ${runtime.url}: HTTP ${response.status}`,
  );
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(bytes.byteLength, runtime.bytes, "Published runtime size differs from the catalog");
  assert.equal(sha256Hex(bytes), runtime.sha256, "Published runtime bytes differ from the catalog");
}

export interface PublishReleaseOptions extends PlanReleaseOptions {
  readonly fetchImpl?: typeof fetch;
}

export async function publishRelease(
  assetsDir: string,
  api: OriginApi,
  options: PublishReleaseOptions = {},
): Promise<PublishReceipt> {
  const plan = planRelease(assetsDir, options);
  await assertPublishedRuntime(plan.catalog.runtime, options.fetchImpl ?? fetch);
  const origin = new RegistryOrigin(api);
  const published: PublishObjectReceipt[] = [];
  for (const object of plan.objects) {
    const outcome = await uploadOnce(origin, object);
    await readBack(origin, object);
    published.push({
      key: object.key,
      filename: object.filename,
      sha256: object.sha256,
      bytes: object.bytes.byteLength,
      contentType: object.contentType,
      outcome,
    });
  }
  const baseUrl = `${programReleaseOrigin}/${plan.releaseId}/`;
  return {
    schema: "waffle-program-publish/1",
    releaseId: plan.releaseId,
    baseUrl,
    catalogUrl: `${baseUrl}${releaseFiles.catalog}`,
    catalogSha256: plan.catalogSha256,
    runtimeVersion: plan.catalog.runtime.version,
    runtimeCommit: plan.catalog.runtime.commit,
    sourceCommit: plan.catalog.sourceCommit,
    objects: published,
  };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  assert.ok(value && value.trim().length > 0, `Set ${name} in the environment`);
  return value.trim();
}

export function originApiFromEnv(): OriginApi {
  const accountId = requiredEnv("R2_ACCOUNT_ID");
  return {
    endpoint: `https://${accountId}.r2.cloudflarestorage.com/${registry.bucket}`,
    accessKeyId: requiredEnv("R2_ACCESS_KEY_ID"),
    secretAccessKey: requiredEnv("R2_SECRET_ACCESS_KEY"),
  };
}

const USAGE = `Usage: bun scripts/publish-program-registry.ts ASSETS_DIR [--dry-run] [--expected-catalog-sha256 HEX] [--output FILE]`;

async function main(argv: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: Array.from(argv),
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean", default: false },
      "expected-catalog-sha256": { type: "string" },
      output: { type: "string" },
    },
  });
  const assets = positionals[0];
  assert.ok(assets && positionals.length === 1, USAGE);
  const expectedCatalogSha256 = values["expected-catalog-sha256"];
  if (values["dry-run"]) {
    const plan = planRelease(assets, { expectedCatalogSha256 });
    for (const object of plan.objects) {
      console.log(
        `${object.sha256}  ${object.bytes.byteLength}  ${object.contentType}  ${object.key}`,
      );
    }
    return;
  }
  const receipt = await publishRelease(assets, originApiFromEnv(), { expectedCatalogSha256 });
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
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
