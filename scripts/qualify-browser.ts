import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  parseFamilyBrowser,
  runFamilyBrowserQualification,
  type FamilyBrowser,
} from "../tools/family-browser-runner.ts";
import { assertBrowserHelperFetches } from "../tools/family-spec.ts";
import { verifyFamilyBundleDirectory, type VerifiedFamilyBundle } from "../tools/family-bundle.ts";
import {
  assertLowerHex40,
  assertNonEmptyString,
  assertPlainObject,
  assertPositiveSafeInt,
  parseStrictJson,
} from "../tools/json-strict.ts";
import {
  FAMILY_PAYLOAD_REQUIRES,
  MEDIA_TYPES,
  RELEASE_FAMILIES,
  RELEASE_SCHEMA_VERSION,
  type KnownFamily,
  type ReleasePayload,
  type ReleasePayloadRequirement,
} from "../tools/release-schema.ts";
import { readCommittedSdkLock } from "../tools/runtime-bootstrap.ts";
import type { WaffleSdkLock } from "../tools/sdk-lock.ts";
import {
  BROWSER_RECEIPT_SCHEMA,
  requiredConsumerProbes,
  verifyConsumerQualificationEntries,
  type ConsumerTransportReceipt,
  type FamilyConsumerQualificationReceipt,
} from "./browser-qualification-receipt.ts";
import {
  DOWNLOAD_RECEIPT_FILENAME,
  DOWNLOAD_RECEIPT_SCHEMA,
  type DownloadedFamilyArtifactRecord,
  type FamilyDownloadReceipt,
} from "./download-family-bundles.ts";
import {
  CONSUMER_TRANSPORT,
  qualifyConsumers,
  type ConsumerQualificationResult,
  type ConsumerQualificationRun,
} from "./program-registry-consumer.ts";
import type { ConsumerProbe, ProbeExpectation } from "./qualification-policy.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const RECEIPT_KEYS = ["schema", "repo", "runId", "runAttempt", "sha", "artifacts"] as const;
const ARTIFACT_KEYS = ["family", "artifactId", "artifactName", "zipDigest", "zipBytes"] as const;

interface CliArgs {
  readonly engine: ReturnType<typeof parseFamilyBrowser>;
  readonly bundlesDir: string;
  readonly families: readonly KnownFamily[];
  readonly outputPath?: string;
  readonly downloadReceiptPath?: string;
  readonly sourceCommit?: string;
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let engineRaw: string | undefined;
  let bundlesDir: string | undefined;
  let familiesRaw: string | undefined;
  let outputPath: string | undefined;
  let downloadReceiptPath: string | undefined;
  let sourceCommit: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--engine") engineRaw = argv[++i];
    else if (arg === "--bundles-dir") bundlesDir = argv[++i];
    else if (arg === "--families") familiesRaw = argv[++i];
    else if (arg === "--output") outputPath = argv[++i];
    else if (arg === "--download-receipt") downloadReceiptPath = argv[++i];
    else if (arg === "--source-commit") sourceCommit = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  assert.ok(engineRaw, "Missing --engine <chromium|firefox|webkit>");
  assert.ok(bundlesDir, "Missing --bundles-dir <dir>");
  assert.ok(familiesRaw, "Missing --families <comma-separated>");
  const seen = new Set<string>();
  const families = familiesRaw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      assert.ok(
        (RELEASE_FAMILIES as readonly string[]).includes(entry),
        `Unknown canonical family: ${entry}`,
      );
      assert.ok(!seen.has(entry), `Duplicate family in --families: ${entry}`);
      seen.add(entry);
      return entry as KnownFamily;
    });
  assert.ok(families.length > 0, "At least one family must be selected for browser qualification");
  return {
    engine: parseFamilyBrowser(engineRaw),
    bundlesDir: resolve(bundlesDir),
    families,
    outputPath: outputPath ? resolve(outputPath) : undefined,
    downloadReceiptPath: downloadReceiptPath ? resolve(downloadReceiptPath) : undefined,
    sourceCommit: sourceCommit ? assertLowerHex40(sourceCommit, "--source-commit") : undefined,
  };
}

function readAndVerifyDownloadReceipt(
  receiptPath: string,
  expectedFamilies: readonly KnownFamily[],
  expectedSourceCommit?: string,
): ReadonlyMap<KnownFamily, DownloadedFamilyArtifactRecord> {
  const parsed = assertPlainObject(
    parseStrictJson(readFileSync(receiptPath, "utf8")),
    "download receipt",
    RECEIPT_KEYS,
  );
  assert.equal(parsed.schema, DOWNLOAD_RECEIPT_SCHEMA, "Unexpected download receipt schema");
  assertNonEmptyString(parsed.repo, "downloadReceipt.repo");
  const runId = assertNonEmptyString(parsed.runId, "downloadReceipt.runId");
  const runAttempt = assertNonEmptyString(parsed.runAttempt, "downloadReceipt.runAttempt");
  const sha = assertLowerHex40(parsed.sha, "downloadReceipt.sha");
  if (process.env.GITHUB_RUN_ID) assert.equal(runId, process.env.GITHUB_RUN_ID);
  if (process.env.GITHUB_RUN_ATTEMPT) assert.equal(runAttempt, process.env.GITHUB_RUN_ATTEMPT);
  if (expectedSourceCommit) assert.equal(sha, expectedSourceCommit);
  assert.ok(Array.isArray(parsed.artifacts), "downloadReceipt.artifacts must be an array");
  const byFamily = new Map<KnownFamily, DownloadedFamilyArtifactRecord>();
  const receiptFamilies: string[] = [];
  for (const [index, raw] of parsed.artifacts.entries()) {
    const obj = assertPlainObject(raw, `downloadReceipt.artifacts[${index}]`, ARTIFACT_KEYS);
    const family = assertNonEmptyString(obj.family, `downloadReceipt.artifacts[${index}].family`);
    assert.ok(
      (RELEASE_FAMILIES as readonly string[]).includes(family),
      `Unknown family in download receipt: ${family}`,
    );
    const artifactId = assertPositiveSafeInt(
      obj.artifactId,
      `downloadReceipt.artifacts[${index}].artifactId`,
    );
    const artifactName = assertNonEmptyString(
      obj.artifactName,
      `downloadReceipt.artifacts[${index}].artifactName`,
    );
    const zipDigest = assertNonEmptyString(
      obj.zipDigest,
      `downloadReceipt.artifacts[${index}].zipDigest`,
    );
    assert.ok(SHA256_DIGEST_PATTERN.test(zipDigest), `Invalid zipDigest: ${zipDigest}`);
    const zipBytes = assertPositiveSafeInt(
      obj.zipBytes,
      `downloadReceipt.artifacts[${index}].zipBytes`,
    );
    const typedFamily = family as KnownFamily;
    assert.ok(!byFamily.has(typedFamily), `Duplicate family in download receipt: ${family}`);
    receiptFamilies.push(typedFamily);
    byFamily.set(typedFamily, {
      family: typedFamily,
      artifactId,
      artifactName,
      zipDigest,
      zipBytes,
    });
  }
  assert.deepEqual(
    receiptFamilies,
    Array.from(expectedFamilies),
    "Download receipt families order/membership differs from --families",
  );
  return byFamily as ReadonlyMap<KnownFamily, DownloadedFamilyArtifactRecord>;
}

function flipLastByte(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  assert.ok(bytes.byteLength > 0, "Cannot corrupt an empty payload");
  const mutated = new Uint8Array(bytes.byteLength);
  mutated.set(bytes);
  mutated[mutated.byteLength - 1] = (mutated[mutated.byteLength - 1]! ^ 0xff) & 0xff;
  return mutated;
}

interface ConsumerServedAsset {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly contentType: string;
}

interface PreparedConsumerProbe {
  readonly family: KnownFamily;
  readonly probe: ConsumerProbe;
  readonly corruptRawPath: string;
  readonly corruptGzipPath: string;
  readonly catalogProgram: Record<string, unknown>;
  readonly catalogArtifacts: readonly Record<string, unknown>[];
}

interface QualificationCatalogFamily {
  readonly name: KnownFamily;
  readonly programs: Record<string, unknown>[];
  readonly artifacts: Record<string, unknown>[];
  readonly payloads: readonly ReleasePayload[];
  readonly requires: readonly ReleasePayloadRequirement[];
}

function registerBundlePayloads(
  bundle: VerifiedFamilyBundle,
  familyEntry: QualificationCatalogFamily,
  assetRoutes: Map<string, ConsumerServedAsset>,
  registeredArtifacts: Set<string>,
): void {
  for (const payload of bundle.manifest.payloads) {
    const assetPath = `/assets/${payload.filename}`;
    if (!assetRoutes.has(assetPath)) {
      const payloadBytes = toArrayBufferView(
        readFileSync(join(bundle.publicDir, payload.filename)),
      );
      assetRoutes.set(assetPath, { bytes: payloadBytes, contentType: MEDIA_TYPES.gzip });
    }
    if (registeredArtifacts.has(payload.filename)) continue;
    registeredArtifacts.add(payload.filename);
    familyEntry.artifacts.push({
      filename: payload.filename,
      sha256: payload.descriptor.compressedSha256,
      bytes: payload.descriptor.compressedBytes,
      mediaType: MEDIA_TYPES.gzip,
    });
  }
}

function ensureCatalogFamilyEntry(
  familyName: KnownFamily,
  byFamily: Map<KnownFamily, QualificationCatalogFamily>,
  bundlesByFamily: ReadonlyMap<KnownFamily, VerifiedFamilyBundle>,
  assetRoutes: Map<string, ConsumerServedAsset>,
  registeredArtifacts: Set<string>,
): QualificationCatalogFamily {
  const existing = byFamily.get(familyName);
  if (existing) return existing;
  const bundle = bundlesByFamily.get(familyName);
  assert.ok(bundle, `Missing verified bundle for qualification catalog family ${familyName}`);
  const entry: QualificationCatalogFamily = {
    name: familyName,
    programs: [],
    artifacts: [],
    payloads: bundle.manifest.payloads,
    requires: FAMILY_PAYLOAD_REQUIRES[familyName],
  };
  byFamily.set(familyName, entry);
  registerBundlePayloads(bundle, entry, assetRoutes, registeredArtifacts);
  return entry;
}

function groupCatalogFamilies(
  targets: readonly PreparedConsumerProbe[],
  bundlesByFamily: ReadonlyMap<KnownFamily, VerifiedFamilyBundle>,
  assetRoutes: Map<string, ConsumerServedAsset>,
): QualificationCatalogFamily[] {
  const byFamily = new Map<KnownFamily, QualificationCatalogFamily>();
  const seenPrograms = new Set<string>();
  const registeredArtifacts = new Set<string>();
  for (const target of targets) {
    const family = ensureCatalogFamilyEntry(
      target.family,
      byFamily,
      bundlesByFamily,
      assetRoutes,
      registeredArtifacts,
    );
    for (const requirement of family.requires) {
      const provider = ensureCatalogFamilyEntry(
        requirement.family,
        byFamily,
        bundlesByFamily,
        assetRoutes,
        registeredArtifacts,
      );
      assert.ok(
        provider.payloads.some((payload) => payload.name === requirement.payload),
        `Family "${target.family}" requires payload "${requirement.family}/${requirement.payload}", which bundle "${requirement.family}" does not declare`,
      );
    }
    const programKey = `${target.family}/${target.probe.programId}`;
    if (seenPrograms.has(programKey)) continue;
    seenPrograms.add(programKey);
    family.programs.push(target.catalogProgram);
    family.artifacts.push(...target.catalogArtifacts);
  }
  return Array.from(byFamily.values());
}

function toArrayBufferView(bytes: Buffer): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function prepareConsumerProbeTarget(
  bundle: VerifiedFamilyBundle,
  probe: ConsumerProbe,
  assetRoutes: Map<string, ConsumerServedAsset>,
): PreparedConsumerProbe {
  const family = bundle.manifest.family;
  const program = bundle.manifest.programs.find((entry) => entry.id === probe.programId);
  assert.ok(program, `Bundle ${family} missing program ${probe.programId}`);
  const wasmBytes = toArrayBufferView(readFileSync(join(bundle.publicDir, program.wasm)));
  const gzipBytes = toArrayBufferView(readFileSync(join(bundle.publicDir, program.gzip)));
  const corruptRawBytes = flipLastByte(wasmBytes);
  const corruptGzipBytes = flipLastByte(gzipBytes);
  const wasmSha = createHash("sha256").update(wasmBytes).digest("hex");
  const gzipSha = createHash("sha256").update(gzipBytes).digest("hex");

  const rawPath = `/assets/${program.wasm}`;
  const gzipPath = `/assets/${program.gzip}`;
  const corruptRawPath = `/assets/corrupt/${family}/${program.wasm}`;
  const corruptGzipPath = `/assets/corrupt/${family}/${program.gzip}`;
  assetRoutes.set(rawPath, { bytes: wasmBytes, contentType: "application/wasm" });
  assetRoutes.set(gzipPath, { bytes: gzipBytes, contentType: "application/gzip" });
  assetRoutes.set(corruptRawPath, { bytes: corruptRawBytes, contentType: "application/wasm" });
  assetRoutes.set(corruptGzipPath, { bytes: corruptGzipBytes, contentType: "application/gzip" });
  for (const { wasm } of program.copies) {
    const bytes = toArrayBufferView(readFileSync(join(bundle.publicDir, wasm)));
    assetRoutes.set(`/assets/${wasm}`, { bytes, contentType: MEDIA_TYPES.wasm });
  }

  return {
    family,
    probe,
    corruptRawPath,
    corruptGzipPath,
    catalogProgram: {
      id: program.id,
      path: program.path,
      aliases: program.aliases,
      wasm: program.wasm,
      gzip: program.gzip,
      copies: program.copies,
      prepared: program.prepared,
    },
    catalogArtifacts: [
      {
        filename: program.wasm,
        sha256: wasmSha,
        bytes: wasmBytes.byteLength,
        mediaType: "application/wasm",
      },
      {
        filename: program.gzip,
        sha256: gzipSha,
        bytes: gzipBytes.byteLength,
        mediaType: "application/gzip",
      },
    ],
  };
}

function toTransportReceipt(
  result: ConsumerQualificationResult,
  expectation: ProbeExpectation,
): ConsumerTransportReceipt {
  return {
    transport: result.transport,
    expectation,
    exitKind: result.command.exitKind,
    status: result.command.status,
    fetchedUrls: result.fetchedUrls,
    failureRejected: result.failureRejected,
    failureMessage: result.failureMessage,
    httpErrorRejectedAsIntegrity: result.httpErrorRejectedAsIntegrity,
    httpErrorMessage: result.httpErrorMessage,
    disposed: result.disposed,
  };
}

async function runViteConsumerQualification(
  engine: FamilyBrowser,
  bundles: readonly VerifiedFamilyBundle[],
  lock: WaffleSdkLock,
): Promise<readonly FamilyConsumerQualificationReceipt[]> {
  const byFamily = new Map(bundles.map((bundle) => [bundle.manifest.family, bundle]));
  const families = bundles.map((bundle) => bundle.manifest.family);
  const probes = requiredConsumerProbes(families);
  assert.ok(probes.length > 0, "At least one family must define a consumer probe");
  const assetRoutes = new Map<string, ConsumerServedAsset>();
  const targets = probes.map(({ family, probe }) => {
    const bundle = byFamily.get(family);
    assert.ok(bundle, `Missing verified bundle for consumer probe family ${family}`);
    return prepareConsumerProbeTarget(bundle, probe, assetRoutes);
  });
  const firstBundle = bundles[0];
  assert.ok(firstBundle, "At least one verified bundle is required for consumer qualification");

  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
  };
  let catalogBytes = Buffer.alloc(0);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/catalog.json") {
        return new Response(catalogBytes, {
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
      const served = assetRoutes.get(pathname);
      if (served) {
        return new Response(served.bytes, {
          headers: { ...cors, "Content-Type": served.contentType },
        });
      }
      return new Response("Not Found", { status: 404, headers: cors });
    },
  });

  try {
    const origin = `http://127.0.0.1:${server.port}`;
    const catalog = {
      schema: RELEASE_SCHEMA_VERSION,
      tag: "programs-v0.0.0-qualify",
      publishedAt: new Date().toISOString(),
      sourceCommit: firstBundle.manifest.sourceCommit,
      assetBase: `${origin}/assets/`,
      runtime: {
        package: "@waffle-os/runtime",
        version: lock.runtime.version,
        commit: lock.runtime.kernelCommit,
        hostInterface: lock.runtime.waffleHostInterface,
      },
      families: groupCatalogFamilies(targets, byFamily, assetRoutes),
    };
    catalogBytes = Buffer.from(JSON.stringify(catalog));
    const catalogSha256 = createHash("sha256").update(catalogBytes).digest("hex");
    const catalogUrl = `${origin}/catalog.json`;

    const runs: ConsumerQualificationRun[] = [];
    for (const target of targets) {
      const expectation = target.probe.expect[engine];
      runs.push(
        {
          catalogUrl,
          catalogSha256,
          transport: CONSUMER_TRANSPORT.RAW,
          command: target.probe,
          expectation,
          failureUrl: `${origin}${target.corruptRawPath}`,
          httpErrorUrl: `${origin}/assets/http-error-404-${target.family}.wasm`,
        },
        {
          catalogUrl,
          catalogSha256,
          transport: CONSUMER_TRANSPORT.GZIP,
          command: target.probe,
          expectation,
          failureUrl: `${origin}${target.corruptGzipPath}`,
          httpErrorUrl: `${origin}/assets/http-error-404-${target.family}.wasm.gz`,
        },
      );
    }

    const results = await qualifyConsumers({ engine, runs });
    const receipts: FamilyConsumerQualificationReceipt[] = targets.map((target, index) => {
      const expectation = target.probe.expect[engine];
      return {
        family: target.family,
        probe: target.probe.name,
        programId: target.probe.programId,
        raw: toTransportReceipt(results[index * 2]!, expectation),
        gzip: toTransportReceipt(results[index * 2 + 1]!, expectation),
      };
    });
    return verifyConsumerQualificationEntries(receipts, engine, families);
  } finally {
    await server.stop(true);
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const lockBytes = readFileSync(join(REPO_ROOT, "waffle-sdk.lock.json"));
  const expectedLockSha256 = createHash("sha256").update(lockBytes).digest("hex");
  const lock = readCommittedSdkLock(REPO_ROOT);

  const defaultReceiptPath = join(args.bundlesDir, DOWNLOAD_RECEIPT_FILENAME);
  const resolvedReceiptPath =
    args.downloadReceiptPath ?? (existsSync(defaultReceiptPath) ? defaultReceiptPath : undefined);
  if (process.env.GITHUB_ACTIONS === "true") {
    assert.ok(
      resolvedReceiptPath && existsSync(resolvedReceiptPath),
      "Download receipt with verified GitHub artifact IDs and digests is required under GITHUB_ACTIONS=true",
    );
  }
  const expectedSourceCommit =
    args.sourceCommit ?? process.env.WAFFLE_PROOF_COMMIT ?? process.env.GITHUB_SHA;
  const downloadRecords = resolvedReceiptPath
    ? readAndVerifyDownloadReceipt(resolvedReceiptPath, args.families, expectedSourceCommit)
    : undefined;

  // Verify every family bundle independently in its own isolated subdirectory (never merged).
  const bundles = args.families.map((family) =>
    verifyFamilyBundleDirectory(join(args.bundlesDir, family), family, {
      repoRoot: REPO_ROOT,
      expectedSdkLockSha256: expectedLockSha256,
      expectedWaffleHostInterface: lock.runtime.waffleHostInterface,
      ...(process.env.GITHUB_RUN_ID ? { expectedRunId: process.env.GITHUB_RUN_ID } : {}),
      ...(process.env.GITHUB_RUN_ATTEMPT
        ? { expectedRunAttempt: process.env.GITHUB_RUN_ATTEMPT }
        : {}),
      ...(expectedSourceCommit ? { expectedSourceCommit } : {}),
    }),
  );
  const result = await runFamilyBrowserQualification({
    engine: args.engine,
    bundles,
  });
  assertBrowserHelperFetches(args.families, result.pageResult.observedAssetFetches);
  const consumerQualification = await runViteConsumerQualification(args.engine, bundles, lock);
  const receipt = {
    schema: BROWSER_RECEIPT_SCHEMA,
    engine: result.engine,
    version: result.version,
    playwright: result.playwright,
    browserBuild: result.browserBuild,
    platform: result.platform,
    arch: result.arch,
    bun: result.bun,
    sdkLockSha256: expectedLockSha256,
    artifactIds: downloadRecords
      ? bundles.map((bundle) => downloadRecords.get(bundle.manifest.family)!.artifactId)
      : undefined,
    families: bundles.map((bundle) => {
      const download = downloadRecords?.get(bundle.manifest.family);
      return {
        family: bundle.manifest.family,
        manifestSha256: bundle.manifestSha256,
        runId: bundle.manifest.runId,
        runAttempt: bundle.manifest.runAttempt,
        ...(download
          ? {
              artifactId: download.artifactId,
              artifactName: download.artifactName,
              artifactZipDigest: download.zipDigest,
            }
          : {}),
      };
    }),
    completedCases: result.pageResult.completed,
    fetchedPrograms: result.pageResult.fetchedPrograms,
    observedAssetFetches: result.pageResult.observedAssetFetches,
    workers: result.workers,
    consumerQualification,
  };
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  if (args.outputPath) {
    mkdirSync(dirname(args.outputPath), { recursive: true });
    writeFileSync(args.outputPath, serialized);
  }
  process.stdout.write(serialized);
}

export type { FamilyDownloadReceipt };

await main();
