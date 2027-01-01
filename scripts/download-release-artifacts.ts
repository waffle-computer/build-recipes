/**
 * Run-attempt-scoped GitHub Actions artifact downloader for release `assemble` and `publish`.
 *
 * - `assemble` mode: resolves every exact `run_attempt`-scoped family bundle, all three browser
 *   qualification receipts (`chromium`, `firefox`, `webkit`), and (when `coreutils` or `findutils`
 *   is selected) the `pair` receipt. Rejects expired, duplicate, missing, unexpected, or
 *   other-attempt artifacts with an explicit instruction to re-run all jobs or dispatch afresh.
 * - `publish` mode: downloads the exact `assembled_artifact_id` (`assembled-<sha>-<run_id>-<run_attempt>`),
 *   verifies its ZIP digest and safe members, extracts it, and verifies `catalog.json` SHA-256
 *   against `--expected-catalog-sha256` before returning.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BROWSER_ENGINES,
  FAMILY,
  RELEASE_FAMILIES,
  type BrowserEngine,
  type KnownFamily,
} from "../tools/release-schema.ts";
import {
  downloadAndExtractSingleArtifact,
  familyArtifactName,
  listAllRunArtifacts,
  selectAttemptFamilyArtifacts,
  type DownloadedFamilyArtifactRecord,
  type GitHubArtifact,
} from "./download-family-bundles.ts";
import { releaseFiles } from "./program-registry.ts";

export { type DownloadedFamilyArtifactRecord };

export const RELEASE_DOWNLOAD_RECEIPT_SCHEMA = "waffle-release-download/1" as const;
export const RELEASE_DOWNLOAD_RECEIPT_FILENAME = "release-download-receipt.json";

export const DOWNLOAD_MODE = {
  ASSEMBLE: "assemble",
  PUBLISH: "publish",
} as const;

export type DownloadMode = (typeof DOWNLOAD_MODE)[keyof typeof DOWNLOAD_MODE];

export interface DownloadedNamedArtifact {
  readonly artifactId: number;
  readonly artifactName: string;
  readonly zipDigest: string;
  readonly zipBytes: number;
}

export interface DownloadedBrowserArtifact extends DownloadedNamedArtifact {
  readonly engine: BrowserEngine;
}

export interface ReleaseAssembleDownloadReceipt {
  readonly schema: typeof RELEASE_DOWNLOAD_RECEIPT_SCHEMA;
  readonly repo: string;
  readonly runId: string;
  readonly runAttempt: string;
  readonly sha: string;
  readonly families: readonly DownloadedFamilyArtifactRecord[];
  readonly browsers: readonly DownloadedBrowserArtifact[];
  readonly pair?: DownloadedNamedArtifact;
}

export function browserArtifactName(
  engine: BrowserEngine,
  sha: string,
  runId: string,
  runAttempt: string,
): string {
  return `browser-${engine}-${sha}-${runId}-${runAttempt}`;
}

export function pairArtifactName(sha: string, runId: string, runAttempt: string): string {
  return `pair-${sha}-${runId}-${runAttempt}`;
}

export function assembledArtifactName(sha: string, runId: string, runAttempt: string): string {
  return `assembled-${sha}-${runId}-${runAttempt}`;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function selectExactSingleArtifact(
  allArtifacts: readonly GitHubArtifact[],
  expectedName: string,
  familyOrLabel: string,
  runId: string,
  runAttempt: string,
): GitHubArtifact {
  const matches = allArtifacts.filter((entry) => entry.name === expectedName);
  if (matches.length === 0) {
    throw new Error(
      `Missing ${familyOrLabel} artifact "${expectedName}" for run ${runId} attempt ${runAttempt}. ` +
        "Trigger a fresh workflow_dispatch instead of re-running jobs in an existing run.",
    );
  }
  assert.equal(
    matches.length,
    1,
    `Duplicate artifact "${expectedName}" (${matches.length} entries) in run ${runId}`,
  );
  const chosen = matches[0]!;
  assert.equal(chosen.expired, false, `Artifact "${expectedName}" (${chosen.id}) is expired`);
  return chosen;
}

const RELEASE_ARTIFACT_PREFIXES = ["family-", "browser-", "pair-", "assembled-"] as const;

function assertNoUnexpectedReleaseArtifacts(
  allArtifacts: readonly GitHubArtifact[],
  expectedNames: ReadonlySet<string>,
  runId: string,
  runAttempt: string,
): void {
  for (const artifact of allArtifacts) {
    if (!RELEASE_ARTIFACT_PREFIXES.some((prefix) => artifact.name.startsWith(prefix))) continue;
    assert.ok(
      expectedNames.has(artifact.name),
      `Unexpected release artifact "${artifact.name}" (${artifact.id}) in run ${runId} attempt ${runAttempt}. ` +
        "Trigger a fresh workflow_dispatch instead of re-running jobs in an existing run.",
    );
  }
}

export function selectAssembleArtifacts(
  allArtifacts: readonly GitHubArtifact[],
  options: {
    readonly sha: string;
    readonly runId: string;
    readonly runAttempt: string;
    readonly families: readonly KnownFamily[];
  },
): {
  readonly families: readonly {
    readonly family: KnownFamily;
    readonly artifact: GitHubArtifact;
  }[];
  readonly browsers: readonly {
    readonly engine: BrowserEngine;
    readonly artifact: GitHubArtifact;
  }[];
  readonly pair?: GitHubArtifact;
} {
  const selectedFamilies = selectAttemptFamilyArtifacts(allArtifacts, options);
  const selectedBrowsers = BROWSER_ENGINES.map((engine) => ({
    engine,
    artifact: selectExactSingleArtifact(
      allArtifacts,
      browserArtifactName(engine, options.sha, options.runId, options.runAttempt),
      `browser (${engine})`,
      options.runId,
      options.runAttempt,
    ),
  }));
  const needsPair =
    options.families.includes(FAMILY.COREUTILS) || options.families.includes(FAMILY.FINDUTILS);
  const pair = needsPair
    ? selectExactSingleArtifact(
        allArtifacts,
        pairArtifactName(options.sha, options.runId, options.runAttempt),
        "pair qualification",
        options.runId,
        options.runAttempt,
      )
    : undefined;

  const expectedNames = new Set<string>([
    ...options.families.map((family) =>
      familyArtifactName(family, options.sha, options.runId, options.runAttempt),
    ),
    ...BROWSER_ENGINES.map((engine) =>
      browserArtifactName(engine, options.sha, options.runId, options.runAttempt),
    ),
    ...(pair ? [pair.name] : []),
  ]);
  assertNoUnexpectedReleaseArtifacts(
    allArtifacts,
    expectedNames,
    options.runId,
    options.runAttempt,
  );
  return { families: selectedFamilies, browsers: selectedBrowsers, ...(pair ? { pair } : {}) };
}

export function selectAssembledArtifactForPublish(
  allArtifacts: readonly GitHubArtifact[],
  options: {
    readonly sha: string;
    readonly runId: string;
    readonly runAttempt: string;
    readonly artifactId: number;
  },
): GitHubArtifact {
  const expectedName = assembledArtifactName(options.sha, options.runId, options.runAttempt);
  const chosen = selectExactSingleArtifact(
    allArtifacts,
    expectedName,
    "assembled release",
    options.runId,
    options.runAttempt,
  );
  assert.equal(
    chosen.id,
    options.artifactId,
    `Assembled artifact ID ${chosen.id} disagrees with expected ${options.artifactId}`,
  );
  const extraAssembled = allArtifacts.filter(
    (artifact) => artifact.name.startsWith("assembled-") && artifact.id !== chosen.id,
  );
  assert.equal(
    extraAssembled.length,
    0,
    `Unexpected extra assembled release artifact(s) in run ${options.runId}: ${extraAssembled.map((entry) => entry.name).join(", ")}. Trigger a fresh workflow_dispatch instead of re-running jobs.`,
  );
  return chosen;
}

function parseFamiliesCsv(raw: string): KnownFamily[] {
  const seen = new Set<string>();
  const families = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      assert.ok(
        (RELEASE_FAMILIES as readonly string[]).includes(entry),
        `Unknown canonical family: ${entry}`,
      );
      assert.ok(!seen.has(entry), `Duplicate family: ${entry}`);
      seen.add(entry);
      return entry as KnownFamily;
    });
  assert.ok(families.length > 0, "At least one family must be selected");
  return families;
}

interface ParsedCli {
  readonly mode: DownloadMode;
  readonly repo: string;
  readonly runId: string;
  readonly runAttempt: string;
  readonly sha: string;
  readonly destDir: string;
  readonly families?: readonly KnownFamily[];
  readonly artifactId?: number;
  readonly expectedCatalogSha256?: string;
}

export function parseReleaseDownloadCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedCli {
  let mode: string | undefined;
  let repo = env.GITHUB_REPOSITORY;
  let runId = env.GITHUB_RUN_ID;
  let runAttempt = env.GITHUB_RUN_ATTEMPT;
  let sha = env.GITHUB_SHA;
  let destDir: string | undefined;
  let familiesRaw: string | undefined;
  let artifactIdRaw: string | undefined;
  let expectedCatalogSha256: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode") mode = argv[++i];
    else if (arg === "--repo") repo = argv[++i];
    else if (arg === "--run-id") runId = argv[++i];
    else if (arg === "--run-attempt") runAttempt = argv[++i];
    else if (arg === "--sha") sha = argv[++i];
    else if (arg === "--dest") destDir = argv[++i];
    else if (arg === "--families") familiesRaw = argv[++i];
    else if (arg === "--artifact-id") artifactIdRaw = argv[++i];
    else if (arg === "--expected-catalog-sha256") expectedCatalogSha256 = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }

  assert.ok(
    mode === DOWNLOAD_MODE.ASSEMBLE || mode === DOWNLOAD_MODE.PUBLISH,
    `Missing or invalid --mode <assemble|publish>: ${String(mode)}`,
  );
  assert.ok(repo && /^[^/]+\/[^/]+$/.test(repo), `Invalid --repo: ${String(repo)}`);
  assert.ok(runId && /^\d+$/.test(runId), `Invalid --run-id: ${String(runId)}`);
  assert.ok(runAttempt && /^\d+$/.test(runAttempt), `Invalid --run-attempt: ${String(runAttempt)}`);
  assert.ok(sha && /^[0-9a-f]{40}$/.test(sha), `Invalid --sha: ${String(sha)}`);
  assert.ok(destDir, "Missing --dest");

  if (mode === DOWNLOAD_MODE.ASSEMBLE) {
    assert.ok(familiesRaw, "Missing --families for assemble mode");
    return {
      mode,
      repo,
      runId,
      runAttempt,
      sha,
      destDir: resolve(destDir),
      families: parseFamiliesCsv(familiesRaw),
    };
  }
  assert.ok(artifactIdRaw && /^\d+$/.test(artifactIdRaw), "Missing numeric --artifact-id");
  assert.ok(
    expectedCatalogSha256 && /^[0-9a-f]{64}$/.test(expectedCatalogSha256),
    "Missing 64-hex --expected-catalog-sha256",
  );
  return {
    mode,
    repo,
    runId,
    runAttempt,
    sha,
    destDir: resolve(destDir),
    artifactId: Number(artifactIdRaw),
    expectedCatalogSha256,
  };
}

async function runAssembleDownload(args: ParsedCli, token: string): Promise<void> {
  const allArtifacts = await listAllRunArtifacts(args.repo, args.runId, token);
  const selected = selectAssembleArtifacts(allArtifacts, {
    sha: args.sha,
    runId: args.runId,
    runAttempt: args.runAttempt,
    families: args.families!,
  });

  const bundlesDir = join(args.destDir, "bundles");
  const browsersDir = join(args.destDir, "browsers");
  mkdirSync(bundlesDir, { recursive: true });
  mkdirSync(browsersDir, { recursive: true });

  const familyRecords: DownloadedFamilyArtifactRecord[] = [];
  for (const { family, artifact } of selected.families) {
    const record = await downloadAndExtractSingleArtifact(
      artifact,
      token,
      join(bundlesDir, family),
    );
    familyRecords.push({ family, ...record });
  }
  const browserRecords: DownloadedBrowserArtifact[] = [];
  for (const { engine, artifact } of selected.browsers) {
    const record = await downloadAndExtractSingleArtifact(
      artifact,
      token,
      join(browsersDir, engine),
    );
    browserRecords.push({ engine, ...record });
  }
  let pairRecord: DownloadedNamedArtifact | undefined;
  if (selected.pair) {
    pairRecord = await downloadAndExtractSingleArtifact(
      selected.pair,
      token,
      join(args.destDir, "pair"),
    );
  }

  const receipt: ReleaseAssembleDownloadReceipt = {
    schema: RELEASE_DOWNLOAD_RECEIPT_SCHEMA,
    repo: args.repo,
    runId: args.runId,
    runAttempt: args.runAttempt,
    sha: args.sha,
    families: familyRecords,
    browsers: browserRecords,
    ...(pairRecord ? { pair: pairRecord } : {}),
  };
  writeFileSync(
    join(args.destDir, RELEASE_DOWNLOAD_RECEIPT_FILENAME),
    `${JSON.stringify(receipt, null, 2)}\n`,
  );
  console.log(JSON.stringify(receipt));
}

async function runPublishDownload(args: ParsedCli, token: string): Promise<void> {
  const allArtifacts = await listAllRunArtifacts(args.repo, args.runId, token);
  const assembled = selectAssembledArtifactForPublish(allArtifacts, {
    sha: args.sha,
    runId: args.runId,
    runAttempt: args.runAttempt,
    artifactId: args.artifactId!,
  });
  mkdirSync(args.destDir, { recursive: true });
  const extracted = await downloadAndExtractSingleArtifact(assembled, token, args.destDir);
  const catalogPath = join(args.destDir, "assets", releaseFiles.catalog);
  assert.ok(existsSync(catalogPath), `Assembled artifact missing assets/${releaseFiles.catalog}`);
  const actualSha = sha256Hex(readFileSync(catalogPath));
  assert.equal(
    actualSha,
    args.expectedCatalogSha256,
    `Assembled catalog.json SHA-256 ${actualSha} !== expected ${args.expectedCatalogSha256}`,
  );
  console.log(JSON.stringify({ ...extracted, catalogSha256: actualSha }));
}

async function main(): Promise<void> {
  const args = parseReleaseDownloadCliArgs(process.argv.slice(2));
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  assert.ok(token, "GITHUB_TOKEN with actions:read is required to enumerate run artifacts");
  if (args.mode === DOWNLOAD_MODE.ASSEMBLE) {
    await runAssembleDownload(args, token);
    return;
  }
  await runPublishDownload(args, token);
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url;

if (isEntrypoint) {
  await main();
}
