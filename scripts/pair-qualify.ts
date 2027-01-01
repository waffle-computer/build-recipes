import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  verifyEchoPairEvidence,
  writeEchoPairEvidence,
  type EchoPairEvidenceReceipt,
} from "../packages/coreutils/scripts/echo-artifact.ts";
import {
  proofIdentity,
  verifyXargsArtifact,
  writeXargsArtifact,
  type ArtifactIdentity,
  type XargsArtifactReceipt,
} from "../packages/findutils/scripts/xargs-artifact.ts";
import { verifyFamilyBundleDirectory, type VerifiedFamilyBundle } from "../tools/family-bundle.ts";
import { parseStrictJson } from "../tools/json-strict.ts";
import { readCommittedSdkLock } from "../tools/runtime-bootstrap.ts";
import { PAIR_PEERS, type MissingPairPeer } from "./ci-plan.ts";
import { DOWNLOAD_RECEIPT_SCHEMA } from "./download-family-bundles.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

export const PAIR_QUALIFICATION_SCHEMA = "waffle-pair-qualification/1" as const;

export interface PairQualifyCliArgs {
  readonly bundlesDir: string;
  readonly downloadReceiptPath?: string;
  readonly missingPeer: MissingPairPeer;
  readonly outputPath?: string;
}

export interface PairQualificationReceipt {
  readonly schema: typeof PAIR_QUALIFICATION_SCHEMA;
  readonly sourceCommit: string;
  readonly runId: string | null;
  readonly runAttempt: string | null;
  readonly missingPeer: MissingPairPeer;
  readonly sdkLockSha256: string;
  readonly coreutilsBundleManifestSha256: string | null;
  readonly findutilsBundleManifestSha256: string | null;
  readonly echoGuestSha256: string;
  readonly xargsGuestSha256: string;
  readonly passed: true;
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function parsePairQualifyArgs(argv: readonly string[]): PairQualifyCliArgs {
  let bundlesDir: string | undefined;
  let downloadReceiptPath: string | undefined;
  let missingPeer: MissingPairPeer = PAIR_PEERS.none;
  let outputPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--bundles-dir") {
      bundlesDir = argv[++i];
      assert.ok(bundlesDir, "Missing value for --bundles-dir");
    } else if (arg === "--download-receipt") {
      downloadReceiptPath = argv[++i];
      assert.ok(downloadReceiptPath, "Missing value for --download-receipt");
    } else if (arg === "--missing-peer") {
      const value = argv[++i];
      assert.ok(
        value === PAIR_PEERS.none ||
          value === PAIR_PEERS.coreutils ||
          value === PAIR_PEERS.findutils,
        `Invalid --missing-peer value: ${String(value)}`,
      );
      missingPeer = value;
    } else if (arg === "--output") {
      outputPath = argv[++i];
      assert.ok(outputPath, "Missing value for --output");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  assert.ok(bundlesDir, "Missing --bundles-dir");
  return {
    bundlesDir: resolve(bundlesDir),
    downloadReceiptPath: downloadReceiptPath ? resolve(downloadReceiptPath) : undefined,
    missingPeer,
    outputPath: outputPath ? resolve(outputPath) : undefined,
  };
}

function stripGithubTokens(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env };
  delete cleaned.GITHUB_TOKEN;
  delete cleaned.GH_TOKEN;
  return cleaned;
}

type PairFamily = typeof PAIR_PEERS.coreutils | typeof PAIR_PEERS.findutils;

export function verifyDownloadReceiptBindings(
  receiptPath: string,
  expectedFamilies: readonly PairFamily[],
  identity: ArtifactIdentity,
): void {
  const raw = parseStrictJson(readFileSync(receiptPath, "utf8")) as {
    readonly schema?: unknown;
    readonly sha?: unknown;
    readonly runId?: unknown;
    readonly runAttempt?: unknown;
    readonly artifacts?: readonly { readonly family?: unknown }[];
  };
  assert.equal(raw.schema, DOWNLOAD_RECEIPT_SCHEMA, "Download receipt schema mismatch");
  assert.equal(
    raw.sha,
    identity.sourceCommit,
    "Download receipt sha does not match checked-out commit",
  );
  if (identity.runId !== null) {
    assert.equal(
      typeof raw.runId === "string" ? raw.runId : "",
      identity.runId,
      "Download receipt runId does not match current run",
    );
  }
  if (identity.runAttempt !== null) {
    assert.equal(
      typeof raw.runAttempt === "string" ? raw.runAttempt : "",
      identity.runAttempt,
      "Download receipt runAttempt does not match current attempt",
    );
  }
  assert.ok(Array.isArray(raw.artifacts), "Download receipt missing artifacts array");
  const downloaded: string[] = [];
  for (const entry of raw.artifacts) {
    assert.ok(
      typeof entry.family === "string" && entry.family.length > 0,
      "Download receipt artifact entry missing family name",
    );
    downloaded.push(entry.family);
  }
  const uniqueDownloaded = Array.from(new Set(downloaded));
  assert.equal(
    uniqueDownloaded.length,
    downloaded.length,
    "Download receipt contains duplicate family entries",
  );
  const sortedDownloaded = uniqueDownloaded.toSorted();
  const sortedExpected = Array.from(expectedFamilies);
  sortedExpected.sort();
  assert.deepEqual(
    sortedDownloaded,
    sortedExpected,
    `Download receipt families (${uniqueDownloaded.join(", ")}) do not match planned pair subset (${expectedFamilies.join(", ")})`,
  );
}

export interface RunPairQualificationOptions {
  readonly repoRoot?: string;
  readonly bundlesDir: string;
  readonly downloadReceiptPath?: string;
  readonly missingPeer: MissingPairPeer;
  readonly outputPath?: string;
  readonly allowLocalIdentity?: boolean;
  readonly verifyBundle?: typeof verifyFamilyBundleDirectory;
  readonly writeLocalXargs?: typeof writeXargsArtifact;
  readonly writeLocalEcho?: typeof writeEchoPairEvidence;
  readonly localDistDirs?: {
    readonly coreutils?: string;
    readonly findutils?: string;
  };
  readonly runCommand?: (
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ) => void;
}

function defaultRunCommand(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): void {
  execFileSync(command, Array.from(args), {
    cwd: options.cwd,
    env: options.env,
    stdio: "inherit",
    maxBuffer: 32 * 1024 * 1024,
  });
}

export function runPairQualification(
  options: RunPairQualificationOptions,
): PairQualificationReceipt {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const runCmd = options.runCommand ?? defaultRunCommand;
  const verifyBundle = options.verifyBundle ?? verifyFamilyBundleDirectory;
  const writeLocalXargs = options.writeLocalXargs ?? writeXargsArtifact;
  const writeLocalEcho = options.writeLocalEcho ?? writeEchoPairEvidence;
  const cleanEnv = stripGithubTokens(process.env);
  const lockBytes = readFileSync(join(repoRoot, "waffle-sdk.lock.json"));
  const sdkLockSha256 = sha256Hex(lockBytes);
  const lock = readCommittedSdkLock(repoRoot);
  const identity = proofIdentity({
    root: repoRoot,
    allowLocalIdentity: options.allowLocalIdentity ?? true,
  });

  const expectedBundles: PairFamily[] = [];
  if (options.missingPeer !== PAIR_PEERS.coreutils) expectedBundles.push(PAIR_PEERS.coreutils);
  if (options.missingPeer !== PAIR_PEERS.findutils) expectedBundles.push(PAIR_PEERS.findutils);

  if (options.downloadReceiptPath) {
    verifyDownloadReceiptBindings(options.downloadReceiptPath, expectedBundles, identity);
  }

  const bundleOptions = {
    repoRoot,
    expectedSdkLockSha256: sdkLockSha256,
    expectedWaffleHostInterface: lock.runtime.waffleHostInterface,
    expectedSourceCommit: identity.sourceCommit,
    ...(identity.runId ? { expectedRunId: identity.runId } : {}),
    ...(identity.runAttempt ? { expectedRunAttempt: identity.runAttempt } : {}),
  };

  let coreutilsBundle: VerifiedFamilyBundle | undefined;
  let findutilsBundle: VerifiedFamilyBundle | undefined;
  if (expectedBundles.includes(PAIR_PEERS.coreutils)) {
    coreutilsBundle = verifyBundle(
      join(options.bundlesDir, PAIR_PEERS.coreutils),
      PAIR_PEERS.coreutils,
      bundleOptions,
    );
  }
  if (expectedBundles.includes(PAIR_PEERS.findutils)) {
    findutilsBundle = verifyBundle(
      join(options.bundlesDir, PAIR_PEERS.findutils),
      PAIR_PEERS.findutils,
      bundleOptions,
    );
  }

  const scratch = mkdtempSync(join(tmpdir(), "waffle-pair-qualify-"));
  try {
    let echoEvidence: EchoPairEvidenceReceipt;
    let echoDistDir: string;
    let xargsReceipt: XargsArtifactReceipt;
    let xargsDir: string;

    if (coreutilsBundle && findutilsBundle) {
      echoDistDir = coreutilsBundle.publicDir;
      echoEvidence = verifyEchoPairEvidence(
        join(coreutilsBundle.bundleDir, "evidence", "pair-evidence"),
        echoDistDir,
        {
          root: repoRoot,
          expectedIdentity: identity,
          verifyRecordedEnvironmentOnly: true,
          allowLocalIdentity: options.allowLocalIdentity,
        },
      );
      xargsDir = join(findutilsBundle.bundleDir, "evidence", "pair-evidence");
      xargsReceipt = verifyXargsArtifact(xargsDir, {
        root: repoRoot,
        stagedDir: findutilsBundle.publicDir,
        expectedIdentity: identity,
        expectedEnvironment: echoEvidence.environment,
        verifyRecordedEnvironmentOnly: true,
        allowLocalIdentity: options.allowLocalIdentity,
      }).receipt;
    } else if (coreutilsBundle) {
      echoDistDir = coreutilsBundle.publicDir;
      echoEvidence = verifyEchoPairEvidence(
        join(coreutilsBundle.bundleDir, "evidence", "pair-evidence"),
        echoDistDir,
        {
          root: repoRoot,
          expectedIdentity: identity,
          verifyRecordedEnvironmentOnly: true,
          allowLocalIdentity: options.allowLocalIdentity,
        },
      );
      runCmd("bun", ["run", "build:xargs"], {
        cwd: join(repoRoot, "packages", PAIR_PEERS.findutils),
        env: cleanEnv,
      });
      xargsDir = join(scratch, "xargs-fixture");
      writeLocalXargs(xargsDir, {
        root: repoRoot,
        allowLocalIdentity: options.allowLocalIdentity,
      });
      xargsReceipt = verifyXargsArtifact(xargsDir, {
        root: repoRoot,
        stagedDir:
          options.localDistDirs?.findutils ??
          join(repoRoot, "packages", PAIR_PEERS.findutils, "dist"),
        expectedIdentity: identity,
        expectedEnvironment: echoEvidence.environment,
        verifyRecordedEnvironmentOnly: true,
        allowLocalIdentity: options.allowLocalIdentity,
      }).receipt;
    } else {
      assert.ok(findutilsBundle, "Expected at least one pair bundle to be present");
      xargsDir = join(findutilsBundle.bundleDir, "evidence", "pair-evidence");
      xargsReceipt = verifyXargsArtifact(xargsDir, {
        root: repoRoot,
        stagedDir: findutilsBundle.publicDir,
        expectedIdentity: identity,
        verifyRecordedEnvironmentOnly: true,
        allowLocalIdentity: options.allowLocalIdentity,
      }).receipt;
      runCmd("bun", ["run", "build:echo"], {
        cwd: join(repoRoot, "packages", PAIR_PEERS.coreutils),
        env: cleanEnv,
      });
      echoDistDir =
        options.localDistDirs?.coreutils ??
        join(repoRoot, "packages", PAIR_PEERS.coreutils, "dist");
      const echoFixtureDir = join(scratch, "echo-fixture");
      writeLocalEcho(echoFixtureDir, {
        root: repoRoot,
        allowLocalIdentity: options.allowLocalIdentity,
      });
      echoEvidence = verifyEchoPairEvidence(echoFixtureDir, echoDistDir, {
        root: repoRoot,
        expectedIdentity: identity,
        expectedEnvironment: xargsReceipt.environment,
        verifyRecordedEnvironmentOnly: true,
        allowLocalIdentity: options.allowLocalIdentity,
      });
    }

    runCmd("bun", ["test", "tests/echo-wasi.test.ts"], {
      cwd: join(repoRoot, "packages", PAIR_PEERS.coreutils),
      env: {
        ...cleanEnv,
        ECHO_XARGS_ARTIFACT: xargsDir,
        ECHO_COREUTILS_DIST: echoDistDir,
      },
    });

    const receipt: PairQualificationReceipt = {
      schema: PAIR_QUALIFICATION_SCHEMA,
      sourceCommit: identity.sourceCommit,
      runId: identity.runId,
      runAttempt: identity.runAttempt,
      missingPeer: options.missingPeer,
      sdkLockSha256,
      coreutilsBundleManifestSha256: coreutilsBundle?.manifestSha256 ?? null,
      findutilsBundleManifestSha256: findutilsBundle?.manifestSha256 ?? null,
      echoGuestSha256: echoEvidence.echoGuest.sha256,
      xargsGuestSha256: xargsReceipt.guest.sha256,
      passed: true,
    };

    if (options.outputPath) {
      mkdirSync(dirname(options.outputPath), { recursive: true });
      writeFileSync(options.outputPath, `${JSON.stringify(receipt, null, 2)}\n`);
    }
    return receipt;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url;

if (isEntrypoint) {
  const args = parsePairQualifyArgs(process.argv.slice(2));
  const receipt = runPairQualification({
    bundlesDir: args.bundlesDir,
    downloadReceiptPath: args.downloadReceiptPath,
    missingPeer: args.missingPeer,
    outputPath: args.outputPath,
  });
  console.log(JSON.stringify(receipt, null, 2));
}
