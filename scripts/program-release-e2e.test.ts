import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { notices as btopNotices } from "../packages/btop/scripts/notices.ts";
import { configPayloadFixture } from "../tools/payloads/config-fixture.ts";
import type { PreparedReceipt } from "@waffle-os/runtime/programs";
import {
  createDeterministicTarGz,
  stageProgram,
  VerificationMode,
  type ProgramPreparation,
  type WafflifyProcessOperation,
} from "@waffle-os/runtime/tooling";
import {
  stageOrdinaryContinuationFixture,
  stageThreadedForkFixture,
  stageThreadedFixture,
} from "../tools/threads/threaded-fork-fixture.ts";
import { acceptanceCasesForFamilies } from "../tools/family-acceptance.ts";
import {
  FAMILY_BUNDLE_SCHEMA,
  type FamilyBundleEvidenceFile,
  type FamilyBundleManifest,
  type FamilyBundleProgramRecord,
  type FamilyBundlePublicFile,
} from "../tools/family-bundle.ts";
import {
  browserHelpers,
  deriveUpstreamsFromSourceLock,
  FAMILY_EXTRA_EVIDENCE_FILES,
  FAMILY_LICENSE_METADATA,
  licenseFileSourcePath,
  QUALIFICATION_MODE,
  readFamilyInventory,
  requiredGatesForFamily,
} from "../tools/family-spec.ts";
import {
  isUpstreamArchiveFamily,
  upstreamArchiveEntryPath,
  type PinnedUpstreamArchive,
} from "../tools/offline/upstream-archives.ts";
import { admitProgramArtifacts } from "../tools/program-admission.ts";
import { collectFamilySpdxClosure } from "../tools/program-license-closure.ts";
import { verifyBtopNotices } from "../tools/notices/btop.ts";
import { wasiLibcNotices } from "../tools/notices/library-notices.ts";
import { sourceDirections } from "../tools/notices/public-notices.ts";
import { fetchLibcSource } from "../tools/offline/libc-source-fixture.ts";
import { buildCorrespondingSourceArchive } from "../tools/program-source-archive.ts";
import {
  computeFamilyInputDigest,
  requiredSourceInputsForFamily,
} from "../tools/staged-cache/program-key.ts";
import {
  PYTHON_PRODUCER_FILENAME,
  PYTHON_PRODUCER_SCHEMA,
  PYTHON_STDLIB_FILENAME,
} from "../tools/payloads/python-descriptor.ts";
import {
  BROWSER_ENGINES,
  CANONICAL_FAMILIES,
  CANONICAL_PROGRAM_COUNT,
  expectedAssetBase,
  expectedMediaTypeForFilename,
  FAMILY,
  PYTHON_STDLIB_PAYLOAD,
  RELEASE_OPERATIONS,
  RELEASE_SCHEMA_VERSION,
  parseReleaseCatalogJson,
  type CanonicalFamily,
  type ReleasePayload,
} from "../tools/release-schema.ts";
import { readCommittedSdkLock } from "../tools/runtime-bootstrap.ts";
import {
  defaultSdkCacheDir,
  verifyAndLoadInstalledSdk,
  withPinnedProgramPreparation,
} from "../tools/wafflify-cli.ts";
import {
  BROWSER_RECEIPT_SCHEMA,
  expectedConsumerPayloadFilenames,
  requiredConsumerProbes,
} from "./browser-qualification-receipt.ts";
import { ORDINARY_EXIT_KIND } from "./qualification-policy.ts";
import { PAIR_PEERS } from "./ci-plan.ts";
import {
  browserArtifactName,
  pairArtifactName,
  RELEASE_DOWNLOAD_RECEIPT_SCHEMA,
} from "./download-release-artifacts.ts";
import { PAIR_QUALIFICATION_SCHEMA } from "./pair-qualify.ts";
import { errorCacheControl, mediaType, registry, releaseFiles } from "./program-registry.ts";
import { runFixture } from "./program-registry-fixture.ts";
import { assembleProgramRelease } from "./program-release.ts";
import { runReleasePreflight } from "./program-release-preflight.ts";
import { publishRelease, uploadOutcome } from "./publish-program-registry.ts";

/** The tests start other processes, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

const REPO_ROOT = resolve(import.meta.dirname, "..");
/** Each program is published with a gzip and a Brotli copy. */
const COMPANIONS_PER_PROGRAM = 2;
const RELEASE_TAG = "programs-v0.0.99";

function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", Array.from(args), {
    cwd,
    encoding: "utf8",
  }).trim();
}

function minimalGuest(): Uint8Array {
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02,
    0x01, 0x00, 0x05, 0x05, 0x01, 0x01, 0x01, 0x80, 0x20, 0x07, 0x13, 0x02, 0x06, 0x6d, 0x65, 0x6d,
    0x6f, 0x72, 0x79, 0x02, 0x00, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, 0x0a, 0x04,
    0x01, 0x02, 0x00, 0x0b,
  ]);
}

function minimalGuestWithNames(): Uint8Array {
  const base = minimalGuest();
  const nameSection = new Uint8Array([
    0x00, 0x10, 0x04, 0x6e, 0x61, 0x6d, 0x65, 0x01, 0x09, 0x01, 0x00, 0x06, 0x5f, 0x73, 0x74, 0x61,
    0x72, 0x74,
  ]);
  const out = new Uint8Array(base.byteLength + nameSection.byteLength);
  out.set(base, 0);
  out.set(nameSection, base.byteLength);
  return out;
}
interface StagedTemplate {
  readonly rawBytes: Uint8Array;
  readonly wasm: Buffer;
  readonly gzip: Buffer;
  readonly brotli: Buffer;
  readonly derivation: Buffer;
  readonly symbols?: Buffer;
  readonly prepared: PreparedReceipt;
}

interface StoredObject {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly contentType: string;
  readonly cacheControl: string;
  readonly etag: string;
}

function parseGithubOutputText(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    result[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return result;
}

const SYNTHETIC_FLAMEGRAPH_PATH =
  "usr/local/lib/python3.15/profiling/sampling/_flamegraph_assets/flamegraph.js";
const SYNTHETIC_FLAMEGRAPH_BYTES = Buffer.from(
  "const data = {{FLAMEGRAPH_DATA}};\nconsole.log(data);\n",
);
const SYNTHETIC_FLAMEGRAPH_SHA256 = sha256Hex(SYNTHETIC_FLAMEGRAPH_BYTES);

function createSyntheticPythonAssets(
  publicDir: string,
  rawWasmPath: string,
  rawWasmBytes: Uint8Array,
  prepare: ProgramPreparation<WafflifyProcessOperation>,
): {
  readonly extraPublic: readonly [string, string][];
  readonly payload: ReleasePayload;
} {
  const stdlibEntries = [
    {
      path: "lib/python3.13/os.py",
      bytes: Buffer.from("print(1)\n"),
      mode: 0o644,
    },
    { path: "lib/python3.13/sys.py", bytes: Buffer.from("x = 2"), mode: 0o644 },
    {
      path: SYNTHETIC_FLAMEGRAPH_PATH,
      bytes: SYNTHETIC_FLAMEGRAPH_BYTES,
      mode: 0o644,
    },
  ];
  const stdlibTarGz = createDeterministicTarGz(stdlibEntries);
  const tarSize = gunzipSync(stdlibTarGz).byteLength;
  const payloadBytes = stdlibEntries.reduce((sum, entry) => sum + entry.bytes.byteLength, 0);
  const descriptor = {
    revision: "a".repeat(40),
    compressedBytes: stdlibTarGz.byteLength,
    compressedSha256: sha256Hex(stdlibTarGz),
    tarBytes: tarSize,
    payloadCount: stdlibEntries.length,
    payloadBytes,
  };
  const producerBytes = Buffer.from(
    JSON.stringify({
      schema: PYTHON_PRODUCER_SCHEMA,
      revision: descriptor.revision,
      interpreterBytes: rawWasmBytes.byteLength,
      assets: { "python.wasm": sha256Hex(rawWasmBytes) },
      stdlib: descriptor,
    }),
  );
  const producerFile = join(publicDir, PYTHON_PRODUCER_FILENAME);
  writeFileSync(join(publicDir, PYTHON_STDLIB_FILENAME), stdlibTarGz);
  writeFileSync(producerFile, producerBytes);
  stageProgram(
    rawWasmPath,
    join(publicDir, "python.wasm"),
    { profile: VerificationMode.None },
    producerFile,
    { prepare, emitReferences: false },
  );
  return {
    extraPublic: [
      [`assets/${PYTHON_PRODUCER_FILENAME}`, PYTHON_PRODUCER_FILENAME],
      [`assets/${PYTHON_STDLIB_FILENAME}`, PYTHON_STDLIB_FILENAME],
    ],
    payload: {
      name: PYTHON_STDLIB_PAYLOAD,
      filename: PYTHON_STDLIB_FILENAME,
      mountPath: "/",
      descriptor: {
        compressedBytes: descriptor.compressedBytes,
        compressedSha256: descriptor.compressedSha256,
        tarBytes: descriptor.tarBytes,
        payloadCount: descriptor.payloadCount,
        payloadBytes: descriptor.payloadBytes,
      },
    },
  };
}

function copyTemplateProgramFiles(
  publicDir: string,
  programId: string,
  template: StagedTemplate,
  hasSymbols: boolean,
): readonly [string, string][] {
  writeFileSync(join(publicDir, `${programId}.wasm`), template.wasm);
  writeFileSync(join(publicDir, `${programId}.wasm.gz`), template.gzip);
  writeFileSync(join(publicDir, `${programId}.wasm.br`), template.brotli);
  writeFileSync(join(publicDir, `${programId}-program.json`), template.derivation);
  const list: [string, string][] = [
    [`dist/${programId}.wasm`, `${programId}.wasm`],
    [`dist/${programId}.wasm.gz`, `${programId}.wasm.gz`],
    [`dist/${programId}.wasm.br`, `${programId}.wasm.br`],
    [`dist/${programId}-program.json`, `${programId}-program.json`],
  ];
  if (hasSymbols && template.symbols) {
    writeFileSync(join(publicDir, `${programId}-symbols.json`), template.symbols);
    list.push([`dist/${programId}-symbols.json`, `${programId}-symbols.json`]);
  }
  return list;
}

function selectProgramTemplate(
  programId: string,
  hasSymbols: boolean,
  templates: {
    readonly gitTemplate: StagedTemplate;
    readonly shellTemplate: StagedTemplate;
    readonly plainTemplate: StagedTemplate;
    readonly symbolsTemplate: StagedTemplate;
  },
): StagedTemplate {
  if (programId === "git") return templates.gitTemplate;
  if (programId === "dash" || programId === "bash" || programId === "init") {
    return templates.shellTemplate;
  }
  if (hasSymbols) return templates.symbolsTemplate;
  return templates.plainTemplate;
}

function populateFamilyPrograms(params: {
  readonly repoRoot: string;
  readonly family: CanonicalFamily;
  readonly publicDir: string;
  readonly inventory: ReturnType<typeof readFamilyInventory>;
  readonly gitTemplate: StagedTemplate;
  readonly shellTemplate: StagedTemplate;
  readonly plainTemplate: StagedTemplate;
  readonly symbolsTemplate: StagedTemplate;
  readonly pythonAssets: ReturnType<typeof createSyntheticPythonAssets>;
  readonly fastfetch: ReturnType<typeof configPayloadFixture>;
  readonly btopPayload: ReleasePayload;
}): {
  readonly publicList: [string, string][];
  readonly programRecords: FamilyBundleProgramRecord[];
} {
  const publicList: [string, string][] = [];
  const programRecords: FamilyBundleProgramRecord[] = [];
  const { family } = params;
  if (family === FAMILY.PYTHON || family === FAMILY.BTOP) {
    const directory = family === FAMILY.PYTHON ? "assets" : "dist";
    const files = [
      `${family}.wasm`,
      `${family}.wasm.gz`,
      `${family}.wasm.br`,
      `${family}-program.json`,
    ];
    for (const filename of files) publicList.push([`${directory}/${filename}`, filename]);
    if (family === FAMILY.PYTHON) publicList.push(...params.pythonAssets.extraPublic);
    else publicList.push([`dist/${params.btopPayload.filename}`, params.btopPayload.filename]);
    const admitted = admitProgramArtifacts(params.publicDir, {
      family,
      recipeRoot: join(params.repoRoot, "packages", family),
      files: publicList.map((entry) => entry[1]),
      requireCompanions: true,
      requireWasiLibcNotice: false,
    });
    const inventory = params.inventory.programs[0]!;
    programRecords.push({
      id: inventory.id,
      target: inventory.target,
      path: inventory.path,
      aliases: inventory.aliases,
      wasm: `${family}.wasm`,
      gzip: `${family}.wasm.gz`,
      brotli: `${family}.wasm.br`,
      copies: [],
      derivation: `${family}-program.json`,
      prepared: admitted.programs[0]!.prepared,
    });
    return { publicList, programRecords };
  }
  if (family === FAMILY.FASTFETCH) {
    const { filename } = params.fastfetch.payload;
    writeFileSync(join(params.publicDir, filename), params.fastfetch.bytes);
    publicList.push([`dist/${filename}`, filename]);
  }
  for (const prog of params.inventory.programs) {
    const hasSymbols = Boolean(prog.symbols);
    const tpl = selectProgramTemplate(prog.id, hasSymbols, params);
    publicList.push(...copyTemplateProgramFiles(params.publicDir, prog.id, tpl, hasSymbols));
    programRecords.push({
      id: prog.id,
      target: prog.target,
      path: prog.path,
      aliases: prog.aliases,
      wasm: `${prog.id}.wasm`,
      gzip: `${prog.id}.wasm.gz`,
      brotli: `${prog.id}.wasm.br`,
      copies: [],
      derivation: `${prog.id}-program.json`,
      prepared: tpl.prepared,
      ...(hasSymbols ? { symbols: `${prog.id}-symbols.json` } : {}),
    });
  }
  return { publicList, programRecords };
}

function writeExtraEvidenceForFamily(
  family: CanonicalFamily,
  evidenceDir: string,
): FamilyBundleEvidenceFile[] {
  const results: FamilyBundleEvidenceFile[] = [];
  for (const { evidence } of browserHelpers(family)) {
    const payload = minimalGuest();
    writeFileSync(join(evidenceDir, "..", evidence), payload);
    results.push({
      path: evidence,
      bytes: payload.byteLength,
      sha256: sha256Hex(payload),
    });
  }
  for (const rel of FAMILY_EXTRA_EVIDENCE_FILES[family]) {
    const filename = rel.split("/").pop()!;
    const payload = Buffer.from(`${JSON.stringify({ family, evidence: filename })}\n`);
    writeFileSync(join(evidenceDir, filename), payload);
    results.push({
      path: `evidence/${filename}`,
      bytes: payload.byteLength,
      sha256: sha256Hex(payload),
    });
  }
  return results;
}

function writePairEvidenceForFamily(
  family: CanonicalFamily,
  evidenceDir: string,
  rawWasmBytes: Uint8Array,
  symbolsBytes: Buffer,
): FamilyBundleEvidenceFile[] {
  if (family !== FAMILY.COREUTILS && family !== FAMILY.FINDUTILS) return [];
  const pairDir = join(evidenceDir, "pair-evidence");
  mkdirSync(pairDir, { recursive: true });
  const wasmName = family === FAMILY.COREUTILS ? "echo.wasm" : "xargs.wasm";
  const localesName = `${wasmName}.locales.json`;
  const localesBytes = Buffer.from(`${JSON.stringify({ program: wasmName })}\n`);
  const rawSha = sha256Hex(rawWasmBytes);
  const receiptPayload =
    family === FAMILY.COREUTILS
      ? { echoGuest: { bytes: rawWasmBytes.byteLength, sha256: rawSha } }
      : { guest: { bytes: rawWasmBytes.byteLength, sha256: rawSha } };
  const receiptBytes = Buffer.from(`${JSON.stringify(receiptPayload, null, 2)}\n`);
  writeFileSync(join(pairDir, wasmName), rawWasmBytes);
  writeFileSync(join(pairDir, localesName), localesBytes);
  writeFileSync(join(pairDir, "receipt.json"), receiptBytes);
  const files: FamilyBundleEvidenceFile[] = [
    {
      path: `evidence/pair-evidence/${wasmName}`,
      bytes: rawWasmBytes.byteLength,
      sha256: rawSha,
    },
    {
      path: `evidence/pair-evidence/${localesName}`,
      bytes: localesBytes.byteLength,
      sha256: sha256Hex(localesBytes),
    },
    {
      path: "evidence/pair-evidence/receipt.json",
      bytes: receiptBytes.byteLength,
      sha256: sha256Hex(receiptBytes),
    },
  ];
  if (family === FAMILY.COREUTILS) {
    writeFileSync(join(pairDir, "echo-symbols.json"), symbolsBytes);
    files.push({
      path: "evidence/pair-evidence/echo-symbols.json",
      bytes: symbolsBytes.byteLength,
      sha256: sha256Hex(symbolsBytes),
    });
  }
  return files;
}

async function handleInMemoryR2Put(
  request: Request,
  key: string,
  store: Map<string, StoredObject>,
): Promise<Response> {
  if (request.headers.get("if-none-match") === "*" && store.has(key)) {
    return new Response("<Error/>", { status: 412 });
  }
  const raw = new Uint8Array(await request.arrayBuffer());
  const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
  bytes.set(raw);
  store.set(key, {
    bytes,
    contentType: request.headers.get("content-type") ?? "application/octet-stream",
    cacheControl: request.headers.get("cache-control") ?? "",
    etag: `"${sha256Hex(bytes)}"`,
  });
  return new Response(null, { status: 200 });
}

function createInMemoryR2AndEdge(runtimeBytes: Uint8Array<ArrayBuffer>) {
  const store = new Map<string, StoredObject>();
  const hits = new Map<string, number>();

  const r2Fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const prefix = `/${registry.bucket}/`;
    const key = url.pathname.startsWith(prefix)
      ? url.pathname.slice(prefix.length)
      : url.pathname.slice(1);

    if (request.method === "PUT") {
      return await handleInMemoryR2Put(request, key, store);
    }

    const entry = store.get(key);
    if (!entry) return new Response("Not Found", { status: 404 });
    const headers: Record<string, string> = {
      "content-type": entry.contentType,
      "cache-control": entry.cacheControl,
      etag: entry.etag,
    };
    return new Response(request.method === "HEAD" ? null : entry.bytes, {
      status: 200,
      headers,
    });
  }) as typeof fetch;

  const edgeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const key = new URL(request.url).pathname.replace(/^\/+/, "");
    const entry = store.get(key);
    const publicHeaders = {
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    };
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
        headers: {
          ...publicHeaders,
          "cache-control": entry.cacheControl,
          etag: entry.etag,
        },
      });
    }
    const count = (hits.get(key) ?? 0) + 1;
    hits.set(key, count);
    const acceptEncoding = request.headers.get("accept-encoding") ?? "";
    const headers: Record<string, string> = {
      ...publicHeaders,
      "content-type": entry.contentType,
      "cache-control": entry.cacheControl,
      etag: entry.etag,
      "cf-cache-status": count > 1 ? "HIT" : "MISS",
    };
    if (acceptEncoding !== "identity" && entry.contentType === mediaType.wasm) {
      headers["content-encoding"] = "br";
    }
    return new Response(request.method === "HEAD" ? null : entry.bytes, {
      status: 200,
      headers,
    });
  }) as typeof fetch;

  const runtimeFetch = (async () =>
    new Response(runtimeBytes, { status: 200 })) as unknown as typeof fetch;

  const r2Api: Parameters<typeof publishRelease>[1] = {
    endpoint: "https://mock-r2.invalid",
    accessKeyId: "test-key",
    secretAccessKey: "test-secret",
    fetch: r2Fetch,
  };
  return { r2Api, edgeFetch, runtimeFetch, store };
}

async function runFullFamilyPipelineEndToEnd(): Promise<void> {
  const lockBytes = readFileSync(join(REPO_ROOT, "waffle-sdk.lock.json"));
  const sdkLockSha256 = sha256Hex(lockBytes);
  const lock = readCommittedSdkLock(REPO_ROOT);
  const cacheDir = defaultSdkCacheDir(REPO_ROOT);
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir });
  const libcSourceArchiveBytes = await fetchLibcSource(sdk, cacheDir);

  const sdkArchivesDir = join(cacheDir, "archives");
  const runtimeTarballBytes = readFileSync(
    join(sdkArchivesDir, `runtime-${lock.runtime.version}-${lock.runtime.sha256}.tgz`),
  );
  const wafflifyArchiveBytes = readFileSync(
    join(sdkArchivesDir, `${lock.wafflify.sha256}-${lock.wafflify.filename}`),
  );

  const scratch = mkdtempSync(join(tmpdir(), "waffle-release-e2e-"));
  try {
    // Shared local clone lets us test a REAL clean annotated tag on origin/main + real scriptTemplates pin!
    const testRepo = join(scratch, "repo");
    runGit(scratch, ["clone", "--shared", "--quiet", REPO_ROOT, testRepo]);
    runGit(testRepo, ["config", "user.email", "test@waffleos.dev"]);
    runGit(testRepo, ["config", "user.name", "Waffle E2E"]);
    const pyPkgArtifactsPath = join(testRepo, "packages/python/package-artifacts.json");
    const pyPkgArtifacts = JSON.parse(readFileSync(pyPkgArtifactsPath, "utf8")) as {
      scriptTemplates: { sha256: string }[];
    };
    pyPkgArtifacts.scriptTemplates[0]!.sha256 = SYNTHETIC_FLAMEGRAPH_SHA256;
    writeFileSync(pyPkgArtifactsPath, `${JSON.stringify(pyPkgArtifacts, null, 2)}\n`);
    runGit(testRepo, ["add", "packages/python/package-artifacts.json"]);
    runGit(testRepo, ["commit", "-q", "-m", "test: bind synthetic python template pin"]);
    const sourceCommit = runGit(testRepo, ["rev-parse", "HEAD"]);
    runGit(testRepo, ["tag", "-a", RELEASE_TAG, "-m", "Waffle E2E test release"]);
    const releasedSource = { repoRoot: testRepo, sourceCommit, releaseTag: RELEASE_TAG };
    // Advance main by an unrelated docs commit so dispatchCommit !== sourceCommit (tag behind main).
    writeFileSync(join(testRepo, "README.md"), "# docs ahead of tag\n");
    runGit(testRepo, ["add", "README.md"]);
    runGit(testRepo, ["commit", "-q", "-m", "docs: commit ahead of release tag"]);
    const dispatchCommit = runGit(testRepo, ["rev-parse", "HEAD"]);
    expect(dispatchCommit).not.toBe(sourceCommit);
    runGit(testRepo, ["update-ref", "refs/remotes/origin/main", dispatchCommit]);
    const commitTree = runGit(testRepo, ["rev-parse", "--verify", `${sourceCommit}^{tree}`]);

    // Stage 1: Execute REAL runReleasePreflight from the dispatch checkout and read its actual GITHUB_OUTPUT file!
    const githubOutputPath = join(scratch, "github-output.txt");
    const preflightPlan = await runReleasePreflight({
      repoRoot: testRepo,
      tag: RELEASE_TAG,
      familiesRaw: "all",
      publish: true,
      workflowSha: dispatchCommit,
      workflowRef: "refs/heads/main",
      requireHeadAtTag: false,
      githubOutputPath,
      verifyRemoteKernel: false,
      verifySdk: async () => {},
    });
    const outputs = parseGithubOutputText(readFileSync(githubOutputPath, "utf8"));
    expect(outputs.publish).toBe("true");
    expect(outputs.source_commit).toBe(sourceCommit);
    expect(outputs.families_csv).toBe(CANONICAL_FAMILIES.join(","));
    const familySourceTrees = preflightPlan.familySourceTrees;

    // Stage 2–4 checkout: switch testRepo to the frozen preflight source_commit (behind main).
    runGit(testRepo, ["checkout", "-q", outputs.source_commit!]);
    const rawWasmPath = join(scratch, "raw-guest.wasm");
    const rawNamedWasmPath = join(scratch, "raw-named-guest.wasm");
    const rawBytes = minimalGuest();
    const rawNamedBytes = minimalGuestWithNames();
    writeFileSync(rawWasmPath, rawBytes);
    writeFileSync(rawNamedWasmPath, rawNamedBytes);

    const gitTplDir = join(scratch, "tpl-git");
    const gitRaw = join(scratch, "git-raw.wasm");
    mkdirSync(gitTplDir);
    const shellTplDir = join(scratch, "tpl-shell");
    const shellRaw = join(scratch, "shell-raw.wasm");
    mkdirSync(shellTplDir);
    const plainTplDir = join(scratch, "tpl-plain");
    const symTplDir = join(scratch, "tpl-sym");
    mkdirSync(plainTplDir, { recursive: true });
    mkdirSync(symTplDir, { recursive: true });
    let pythonAssets: ReturnType<typeof createSyntheticPythonAssets> | undefined;
    const bundlesDir = join(scratch, "bundles");
    const browsersDir = join(scratch, "browsers");
    mkdirSync(bundlesDir, { recursive: true });
    mkdirSync(browsersDir, { recursive: true });

    const btop = configPayloadFixture(testRepo, FAMILY.BTOP);
    const fastfetch = configPayloadFixture(testRepo, FAMILY.FASTFETCH);
    const btopDir = join(bundlesDir, FAMILY.BTOP, "public");
    mkdirSync(btopDir, { recursive: true });
    writeFileSync(join(btopDir, btop.payload.filename), btop.bytes);
    await withPinnedProgramPreparation((prepare) => {
      stageThreadedFixture(
        join(scratch, "btop-raw.wasm"),
        join(btopDir, "btop.wasm"),
        prepare("btop"),
      );
      stageThreadedForkFixture(gitRaw, join(gitTplDir, "git.wasm"), prepare("git", []));
      stageOrdinaryContinuationFixture(shellRaw, join(shellTplDir, "dash.wasm"), prepare("dash"));
      stageProgram(rawWasmPath, join(plainTplDir, "awk.wasm"), {}, undefined, {
        prepare: prepare("awk"),
        emitReferences: false,
      });
      stageProgram(rawNamedWasmPath, join(symTplDir, "echo.wasm"), {}, undefined, {
        prepare: prepare("echo"),
        emitReferences: false,
        emitSymbols: true,
      });
      const pyPublicDir = join(bundlesDir, FAMILY.PYTHON, "public");
      mkdirSync(pyPublicDir, { recursive: true });
      pythonAssets = createSyntheticPythonAssets(
        pyPublicDir,
        rawWasmPath,
        rawBytes,
        prepare("python"),
      );
    });

    const payloads = new Map<string, ReleasePayload[]>([
      [FAMILY.BTOP, [btop.payload]],
      [FAMILY.FASTFETCH, [fastfetch.payload]],
      [FAMILY.PYTHON, [pythonAssets!.payload]],
    ]);
    const gitAdmitted = admitProgramArtifacts(gitTplDir, {
      family: FAMILY.GIT_WASI,
      files: ["git.wasm", "git-program.json"],
      requireCompanions: true,
    });
    const gitTemplate: StagedTemplate = {
      rawBytes: readFileSync(gitRaw),
      wasm: readFileSync(join(gitTplDir, "git.wasm")),
      gzip: readFileSync(join(gitTplDir, "git.wasm.gz")),
      brotli: readFileSync(join(gitTplDir, "git.wasm.br")),
      derivation: readFileSync(join(gitTplDir, "git-program.json")),
      prepared: gitAdmitted.programs[0]!.prepared,
    };
    const shellAdmitted = admitProgramArtifacts(shellTplDir, {
      family: FAMILY.DASH,
      files: ["dash.wasm", "dash-program.json"],
      requireCompanions: true,
    });
    const shellTemplate: StagedTemplate = {
      rawBytes: readFileSync(shellRaw),
      wasm: readFileSync(join(shellTplDir, "dash.wasm")),
      gzip: readFileSync(join(shellTplDir, "dash.wasm.gz")),
      brotli: readFileSync(join(shellTplDir, "dash.wasm.br")),
      derivation: readFileSync(join(shellTplDir, "dash-program.json")),
      prepared: shellAdmitted.programs[0]!.prepared,
    };
    const plainAdmitted = admitProgramArtifacts(plainTplDir, {
      family: FAMILY.AWK,
      files: ["awk.wasm", "awk-program.json"],
      requireCompanions: true,
      requireWasiLibcNotice: false,
    });
    const plainTemplate: StagedTemplate = {
      rawBytes,
      wasm: readFileSync(join(plainTplDir, "awk.wasm")),
      gzip: readFileSync(join(plainTplDir, "awk.wasm.gz")),
      brotli: readFileSync(join(plainTplDir, "awk.wasm.br")),
      derivation: readFileSync(join(plainTplDir, "awk-program.json")),
      prepared: plainAdmitted.programs[0]!.prepared,
    };
    const symAdmitted = admitProgramArtifacts(symTplDir, {
      family: FAMILY.COREUTILS,
      files: ["echo.wasm", "echo-program.json", "echo-symbols.json"],
      expectedProgramIds: ["echo"],
      requireCompanions: true,
      requireWasiLibcNotice: false,
    });
    const symbolsTemplate: StagedTemplate = {
      rawBytes: rawNamedBytes,
      wasm: readFileSync(join(symTplDir, "echo.wasm")),
      gzip: readFileSync(join(symTplDir, "echo.wasm.gz")),
      brotli: readFileSync(join(symTplDir, "echo.wasm.br")),
      derivation: readFileSync(join(symTplDir, "echo-program.json")),
      symbols: readFileSync(join(symTplDir, "echo-symbols.json")),
      prepared: symAdmitted.programs[0]!.prepared,
    };

    // Build all cold family bundles with synthetic upstream archives for archive-backed families.
    const fakeUpstreamArchives = new Map<string, readonly PinnedUpstreamArchive[]>();
    const manifestShaByFamily = new Map<CanonicalFamily, string>();
    const runId = "900";
    const runAttempt = "1";

    for (const family of CANONICAL_FAMILIES) {
      const bundleDir = join(bundlesDir, family);
      const publicDir = join(bundleDir, "public");
      const evidenceDir = join(bundleDir, "evidence");
      const sourcesDir = join(bundleDir, "sources");
      mkdirSync(publicDir, { recursive: true });
      mkdirSync(evidenceDir, { recursive: true });
      mkdirSync(sourcesDir, { recursive: true });

      const inventory = readFamilyInventory(testRepo, family);
      const { publicList, programRecords } = populateFamilyPrograms({
        repoRoot: testRepo,
        family,
        publicDir,
        inventory,
        gitTemplate,
        shellTemplate,
        plainTemplate,
        symbolsTemplate,
        pythonAssets: pythonAssets!,
        fastfetch,
        btopPayload: btop.payload,
      });

      const noticeName = `${family}-NOTICES.txt`;
      const notices = family === FAMILY.BTOP ? btopNotices() : wasiLibcNotices();
      writeFileSync(
        join(publicDir, noticeName),
        sourceDirections(family, releasedSource) + notices,
      );
      publicList.push([`dist/THIRD_PARTY_NOTICES.txt`, noticeName]);

      const licenseMeta = FAMILY_LICENSE_METADATA[family];
      for (const lic of licenseMeta.packageLicenseFiles.concat(licenseMeta.extraLicenseFiles)) {
        copyFileSync(
          licenseFileSourcePath(testRepo, family, lic),
          join(publicDir, lic.publicFilename),
        );
        publicList.push([lic.sourceRelative, lic.publicFilename]);
      }

      const publicFiles: FamilyBundlePublicFile[] = publicList
        .map(([logicalPath, filename]) => {
          const bytes = readFileSync(join(publicDir, filename));
          const fileMediaType = expectedMediaTypeForFilename(filename);
          assert.ok(fileMediaType, `Missing media type for ${filename}`);
          return {
            logicalPath,
            filename,
            bytes: bytes.byteLength,
            sha256: sha256Hex(bytes),
            mediaType: fileMediaType,
          };
        })
        .toSorted((left, right) => left.filename.localeCompare(right.filename));

      const spdx = collectFamilySpdxClosure({
        family,
        packageName: family,
        packageVersion: "0.0.0",
        declaredSpdx: licenseMeta.declaredSpdx,
        packageLicensePaths: licenseMeta.packageLicenseFiles.map((entry) => entry.publicFilename),
        admittedRoot: publicDir,
        artifacts: publicFiles.map((file) => ({
          path: file.filename,
          bytes: file.bytes,
          sha256: file.sha256,
        })),
        upstreams: deriveUpstreamsFromSourceLock(testRepo, family),
      });
      const spdxJson = `${JSON.stringify(spdx, null, 2)}\n`;
      writeFileSync(join(evidenceDir, "spdx.json"), spdxJson);

      const extraEntries: {
        readonly path: string;
        readonly bytes: Buffer;
        readonly mode: number;
      }[] = [];
      if (isUpstreamArchiveFamily(family)) {
        const fakeArchive = Buffer.from(`synthetic-upstream-archive-${family}\n`);
        const fakeSha = sha256Hex(fakeArchive);
        fakeUpstreamArchives.set(family, [
          {
            label: `synthetic-${family}`,
            url: `https://example.invalid/${family}.tar.gz`,
            sha256: fakeSha,
            bytes: fakeArchive.byteLength,
          },
        ]);
        extraEntries.push({
          path: upstreamArchiveEntryPath(fakeSha),
          bytes: fakeArchive,
          mode: 0o644,
        });
      }

      const { requiredFiles, requiredTrees, requiredTrackedPrefixes } =
        requiredSourceInputsForFamily(family);
      const trackedPaths = Array.from(
        new Set([
          `packages/${family}`,
          ...requiredFiles,
          ...requiredTrees,
          ...requiredTrackedPrefixes.map((prefix) =>
            prefix.endsWith("/") ? prefix.slice(0, -1) : prefix,
          ),
        ]),
      );
      const builtSource = buildCorrespondingSourceArchive({
        repoRoot: testRepo,
        family,
        assetBase: expectedAssetBase(RELEASE_TAG),
        sourceCommit,
        sourceTree: commitTree,
        lock,
        runtimeTarballBytes,
        wafflifyArchiveBytes,
        libcSourceArchiveBytes,
        spdx,
        publicArtifacts: publicFiles.map((file) => ({
          path: file.filename,
          filename: file.filename,
          bytes: file.bytes,
          sha256: file.sha256,
          mediaType: file.mediaType,
        })),
        trackedPaths,
        extraEntries,
      });
      const sourceReceiptJson = `${JSON.stringify(builtSource.receipt, null, 2)}\n`;
      writeFileSync(
        join(sourcesDir, builtSource.receipt.archiveFilename),
        builtSource.archiveBytes,
      );
      writeFileSync(join(evidenceDir, "source-receipt.json"), sourceReceiptJson);

      const extraEvidenceFiles = writeExtraEvidenceForFamily(family, evidenceDir);
      const pairEvidenceFiles = writePairEvidenceForFamily(
        family,
        evidenceDir,
        rawBytes,
        symbolsTemplate.symbols!,
      );
      const evidenceFiles: FamilyBundleEvidenceFile[] = [
        {
          path: "evidence/source-receipt.json",
          bytes: Buffer.byteLength(sourceReceiptJson, "utf8"),
          sha256: sha256Hex(sourceReceiptJson),
        },
        {
          path: "evidence/spdx.json",
          bytes: Buffer.byteLength(spdxJson, "utf8"),
          sha256: sha256Hex(spdxJson),
        },
        {
          path: `sources/${builtSource.receipt.archiveFilename}`,
          bytes: builtSource.archiveBytes.byteLength,
          sha256: sha256Hex(builtSource.archiveBytes),
        },
        ...extraEvidenceFiles,
        ...pairEvidenceFiles,
      ].toSorted((left, right) => left.path.localeCompare(right.path));

      const manifest: FamilyBundleManifest = {
        schema: FAMILY_BUNDLE_SCHEMA,
        qualificationMode: QUALIFICATION_MODE.FULL,
        family,
        sourceDirectory: `packages/${family}`,
        sourceCommit,
        sourceTree: familySourceTrees[family]!,
        inputDigest: computeFamilyInputDigest(testRepo, family, sourceCommit),
        releaseTag: RELEASE_TAG,
        runId,
        runAttempt,
        waffleHostInterface: lock.runtime.waffleHostInterface,
        sdkLockSha256,
        programs: programRecords,
        publicFiles,
        evidenceFiles,
        spdxSha256: sha256Hex(spdxJson),
        gates: requiredGatesForFamily(family).map((name) => ({
          name,
          passed: true,
        })),
        payloads: payloads.get(family) ?? [],
      };
      const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
      writeFileSync(join(evidenceDir, "manifest.json"), manifestText);
      manifestShaByFamily.set(family, sha256Hex(manifestText));
    }

    // Write download receipt, all 3 browser receipts, and pair receipt.
    const downloadReceiptPath = join(scratch, "release-download-receipt.json");
    const familyArtifactRecords = CANONICAL_FAMILIES.map((family, index) => ({
      family,
      artifactId: 5000 + index,
      artifactName: `family-${family}-${sourceCommit}-${runId}-${runAttempt}`,
      zipDigest: `sha256:${sha256Hex(`zip-${family}`)}`,
      zipBytes: 2048,
    }));
    writeFileSync(
      downloadReceiptPath,
      `${JSON.stringify(
        {
          schema: RELEASE_DOWNLOAD_RECEIPT_SCHEMA,
          repo: "waffle-computer/build-recipes",
          runId,
          runAttempt,
          sha: sourceCommit,
          families: familyArtifactRecords,
          browsers: BROWSER_ENGINES.map((engine, index) => ({
            engine,
            artifactId: 6000 + index,
            artifactName: browserArtifactName(engine, sourceCommit, runId, runAttempt),
            zipDigest: `sha256:${sha256Hex(`browser-${engine}`)}`,
            zipBytes: 1024,
          })),
          pair: {
            artifactId: 7000,
            artifactName: pairArtifactName(sourceCommit, runId, runAttempt),
            zipDigest: `sha256:${sha256Hex("pair")}`,
            zipBytes: 512,
          },
        },
        null,
        2,
      )}\n`,
    );

    const allExpectedCases = acceptanceCasesForFamilies(CANONICAL_FAMILIES).map(
      (entry) => entry.name,
    );
    const consumerEntriesFor = (engine: (typeof BROWSER_ENGINES)[number]) =>
      requiredConsumerProbes(CANONICAL_FAMILIES).map(({ family, probe }) => {
        const programId = probe.programId;
        const payloadUrls = expectedConsumerPayloadFilenames(family).map(
          (filename) => `http://127.0.0.1/assets/${filename}`,
        );
        return {
          family,
          probe: probe.name,
          programId,
          raw: {
            transport: "raw",
            expectation: probe.expect[engine],
            exitKind: ORDINARY_EXIT_KIND,
            status: 0,
            fetchedUrls: [`http://127.0.0.1/assets/${programId}.wasm`].concat(payloadUrls),
            failureRejected: true,
            failureMessage: "INTEGRITY_MISMATCH: Encoded SHA-256 mismatch: a !== b",
            httpErrorRejectedAsIntegrity: false,
            httpErrorMessage: "HTTP_ERROR: Payload fetch failed: HTTP 404",
            disposed: true,
          },
          gzip: {
            transport: "gzip",
            expectation: probe.expect[engine],
            exitKind: ORDINARY_EXIT_KIND,
            status: 0,
            fetchedUrls: [`http://127.0.0.1/assets/${programId}.wasm.gz`].concat(payloadUrls),
            failureRejected: true,
            failureMessage: "INTEGRITY_MISMATCH: Encoded SHA-256 mismatch: a !== b",
            httpErrorRejectedAsIntegrity: false,
            httpErrorMessage: "HTTP_ERROR: Payload fetch failed: HTTP 404",
            disposed: true,
          },
        };
      });
    const writeFullBrowserReceipt = (
      engine: (typeof BROWSER_ENGINES)[number],
      consumerQualification = consumerEntriesFor(engine),
    ) => {
      writeFileSync(
        join(browsersDir, `browser-${engine}.json`),
        `${JSON.stringify(
          {
            schema: BROWSER_RECEIPT_SCHEMA,
            engine,
            version: "130.0.0",
            playwright: "1.65.2",
            browserBuild: "1",
            platform: "linux",
            arch: "x64",
            bun: "1.4.4",
            sdkLockSha256,
            families: familyArtifactRecords.map((record) => ({
              family: record.family,
              manifestSha256: manifestShaByFamily.get(record.family)!,
              runId,
              runAttempt,
              artifactId: record.artifactId,
              artifactName: record.artifactName,
              artifactZipDigest: record.zipDigest,
            })),
            completedCases: allExpectedCases,
            fetchedPrograms: ["awk"],
            observedAssetFetches: ["/dist/awk/awk.wasm"].concat(
              browserHelpers(FAMILY.GIT_WASI).map((helper) => `/${helper.evidence}`),
            ),
            workers: [],
            consumerQualification,
          },
          null,
          2,
        )}\n`,
      );
    };
    for (const engine of BROWSER_ENGINES) {
      writeFullBrowserReceipt(engine);
    }

    const pairReceiptPath = join(scratch, "pair-qualification.json");
    const rawGuestSha = sha256Hex(rawBytes);
    writeFileSync(
      pairReceiptPath,
      `${JSON.stringify(
        {
          schema: PAIR_QUALIFICATION_SCHEMA,
          sourceCommit,
          runId,
          runAttempt,
          missingPeer: PAIR_PEERS.none,
          sdkLockSha256,
          coreutilsBundleManifestSha256: manifestShaByFamily.get(FAMILY.COREUTILS)!,
          findutilsBundleManifestSha256: manifestShaByFamily.get(FAMILY.FINDUTILS)!,
          echoGuestSha256: rawGuestSha,
          xargsGuestSha256: rawGuestSha,
          passed: true,
        },
        null,
        2,
      )}\n`,
    );

    // Negative check: omitting any required probe from consumerQualification fails full assembly.
    writeFullBrowserReceipt(
      "webkit",
      consumerEntriesFor("webkit").filter((entry) => entry.family !== FAMILY.TAR),
    );
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: testRepo,
          tag: outputs.tag!,
          familiesRaw: outputs.families_csv!,
          operation: RELEASE_OPERATIONS.publish,
          bundlesDir,
          browsersDir,
          pairReceiptPath,
          downloadReceiptPath,
          outDir: join(scratch, "assembled-missing-consumer"),
          expectedRunId: runId,
          expectedRunAttempt: runAttempt,
          expectedSourceCommit: outputs.source_commit!,
          expectedSdkLockSha256: outputs.sdk_lock_sha256!,
          expectedReleaseTag: outputs.tag!,
          resolveUpstreamArchives: (family) => fakeUpstreamArchives.get(family) ?? [],
        }),
      /missing required probes: tar\/smoke/,
    );
    writeFullBrowserReceipt("webkit");

    // Stage 4: Assemble using the EXACT outputs emitted by preflight (families_csv + publish=true)!
    const assembled = assembleProgramRelease({
      repoRoot: testRepo,
      tag: outputs.tag!,
      familiesRaw: outputs.families_csv!,
      operation:
        outputs.publish === "true" ? RELEASE_OPERATIONS.publish : RELEASE_OPERATIONS.dryRun,
      bundlesDir,
      browsersDir,
      pairReceiptPath,
      downloadReceiptPath,
      outDir: join(scratch, "assembled"),
      expectedRunId: runId,
      expectedRunAttempt: runAttempt,
      expectedSourceCommit: outputs.source_commit!,
      expectedSdkLockSha256: outputs.sdk_lock_sha256!,
      expectedReleaseTag: outputs.tag!,
      resolveUpstreamArchives: (family) => fakeUpstreamArchives.get(family) ?? [],
    });
    expect(assembled.families).toEqual(CANONICAL_FAMILIES);
    expect(assembled.sourceArchiveCount).toBe(CANONICAL_FAMILIES.length);
    const assembledCatalog = parseReleaseCatalogJson(
      readFileSync(join(assembled.assetsDir, releaseFiles.catalog), "utf8"),
      { requireFullSet: true },
    );
    expect(assembledCatalog.schema).toBe(RELEASE_SCHEMA_VERSION);
    verifyBtopNotices(
      join(testRepo, "packages", FAMILY.BTOP),
      readFileSync(join(assembled.assetsDir, "btop-NOTICES.txt"), "utf8"),
    );
    for (const entry of assembledCatalog.families) {
      expect(entry.requires).toEqual([]);
      expect(entry.payloads).toEqual(payloads.get(entry.name) ?? []);
    }

    // Stage 5: Publish assembled assets directory directly to mock R2, then verify anonymous edge readback!
    const runtimeCopy = new Uint8Array(new ArrayBuffer(runtimeTarballBytes.byteLength));
    runtimeCopy.set(runtimeTarballBytes);
    const { r2Api, edgeFetch, runtimeFetch, store } = createInMemoryR2AndEdge(runtimeCopy);

    const published = await publishRelease(assembled.assetsDir, r2Api, {
      expectedCatalogSha256: assembled.catalogSha256,
      fetchImpl: runtimeFetch,
    });
    expect(published.catalogSha256).toBe(assembled.catalogSha256);
    expect(published.objects.every((obj) => obj.outcome === uploadOutcome.created)).toBe(true);
    expect(published.objects.at(-1)?.filename).toBe(releaseFiles.catalog);
    expect(store.size).toBe(published.objects.length);

    const readback = await runFixture({
      releaseId: outputs.tag!,
      catalogSha256: assembled.catalogSha256,
      fetchImpl: edgeFetch,
    });
    expect(readback.verifiedSources).toBe(CANONICAL_FAMILIES.length);
    expect(readback.verifiedCompanions).toBe(CANONICAL_PROGRAM_COUNT * COMPANIONS_PER_PROGRAM);
    expect(readback.catalogSha256).toBe(assembled.catalogSha256);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

describe("end-to-end 17-family release pipeline (preflight -> assemble -> publish -> readback)", () => {
  test(
    "pipes actual preflight outputs through full 17-family assembly, write-once R2 publish, and anonymous edge readback",
    runFullFamilyPipelineEndToEnd,
    60_000,
  );
});
