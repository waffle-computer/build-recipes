import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { RELEASE_FAMILIES, type KnownFamily } from "../tools/release-schema.ts";

export const DOWNLOAD_RECEIPT_SCHEMA = "waffle-family-download/1" as const;
export const DOWNLOAD_RECEIPT_FILENAME = "download-receipt.json";

const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CD_SIGNATURE = 0x02014b50;
const ZIP_EOCD_MIN_BYTES = 22;
const ZIP_EOCD_MAX_COMMENT = 0xffff;
const ZIP_CD_HEADER_BYTES = 46;
const ZIP_HOST_UNIX = 3;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_TYPE_REG = 0o100000;
const UNIX_TYPE_DIR = 0o040000;
const UNIX_TYPE_SYMLINK = 0o120000;

export interface GitHubArtifact {
  readonly id: number;
  readonly name: string;
  readonly expired: boolean;
  readonly digest?: string | null;
  readonly archive_download_url: string;
}

interface ArtifactsResponse {
  readonly total_count: number;
  readonly artifacts: readonly GitHubArtifact[];
}

export interface DownloadCliArgs {
  readonly repo: string;
  readonly runId: string;
  readonly runAttempt: string;
  readonly sha: string;
  readonly families: readonly KnownFamily[];
  readonly downloadFamilies: readonly KnownFamily[];
  readonly destDir: string;
}

export interface DownloadedFamilyArtifactRecord {
  readonly family: KnownFamily;
  readonly artifactId: number;
  readonly artifactName: string;
  readonly zipDigest: string;
  readonly zipBytes: number;
}

export interface FamilyDownloadReceipt {
  readonly schema: typeof DOWNLOAD_RECEIPT_SCHEMA;
  readonly repo: string;
  readonly runId: string;
  readonly runAttempt: string;
  readonly sha: string;
  readonly artifacts: readonly DownloadedFamilyArtifactRecord[];
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function familyArtifactName(
  family: KnownFamily,
  sha: string,
  runId: string,
  runAttempt: string,
): string {
  return `family-${family}-${sha}-${runId}-${runAttempt}`;
}

export function parseCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): DownloadCliArgs {
  let repo = env.GITHUB_REPOSITORY;
  let runId = env.GITHUB_RUN_ID;
  let runAttempt = env.GITHUB_RUN_ATTEMPT;
  let sha = env.GITHUB_SHA;
  let familiesRaw: string | undefined;
  let onlyRaw: string | undefined;
  let destDir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo") repo = argv[++i];
    else if (arg === "--run-id") runId = argv[++i];
    else if (arg === "--run-attempt") runAttempt = argv[++i];
    else if (arg === "--sha") sha = argv[++i];
    else if (arg === "--families") familiesRaw = argv[++i];
    else if (arg === "--only") onlyRaw = argv[++i];
    else if (arg === "--dest") destDir = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  assert.ok(repo && /^[^/]+\/[^/]+$/.test(repo), `Invalid --repo: ${String(repo)}`);
  assert.ok(runId && /^\d+$/.test(runId), `Invalid --run-id: ${String(runId)}`);
  assert.ok(runAttempt && /^\d+$/.test(runAttempt), `Invalid --run-attempt: ${String(runAttempt)}`);
  assert.ok(sha && /^[0-9a-f]{40}$/.test(sha), `Invalid --sha: ${String(sha)}`);
  assert.ok(familiesRaw, "Missing --families");
  assert.ok(destDir, "Missing --dest");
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
  assert.ok(families.length > 0, "At least one family is required");
  const downloadFamilies = parseOnlyFilter(onlyRaw, families);
  return { repo, runId, runAttempt, sha, families, downloadFamilies, destDir: resolve(destDir) };
}

function parseOnlyFilter(
  onlyRaw: string | undefined,
  families: readonly KnownFamily[],
): readonly KnownFamily[] {
  if (!onlyRaw) return families;
  const planned = new Set<KnownFamily>(families);
  const seen = new Set<KnownFamily>();
  const selected: KnownFamily[] = [];
  for (const part of onlyRaw.split(",")) {
    const entry = part.trim();
    if (entry.length === 0) continue;
    assert.ok(
      (RELEASE_FAMILIES as readonly string[]).includes(entry),
      `Unknown canonical family in --only: ${entry}`,
    );
    const family = entry as KnownFamily;
    assert.ok(!seen.has(family), `Duplicate family in --only: ${family}`);
    seen.add(family);
    if (planned.has(family)) selected.push(family);
  }
  assert.ok(selected.length > 0, "--only matched none of the planned --families");
  return selected;
}

export function selectAttemptFamilyArtifacts(
  allArtifacts: readonly GitHubArtifact[],
  selection: Pick<DownloadCliArgs, "families" | "sha" | "runId" | "runAttempt">,
): readonly { readonly family: KnownFamily; readonly artifact: GitHubArtifact }[] {
  const expectedByName = new Map<string, KnownFamily>();
  for (const family of selection.families) {
    expectedByName.set(
      familyArtifactName(family, selection.sha, selection.runId, selection.runAttempt),
      family,
    );
  }

  const attemptSuffix = `-${selection.runId}-${selection.runAttempt}`;
  const familyArtifacts = allArtifacts.filter((artifact) => artifact.name.startsWith("family-"));
  const unexpectedSameAttempt = familyArtifacts.filter(
    (artifact) => artifact.name.endsWith(attemptSuffix) && !expectedByName.has(artifact.name),
  );
  if (unexpectedSameAttempt.length > 0) {
    throw new Error(
      `Found unexpected family artifacts for run ${selection.runId} attempt ${selection.runAttempt}: ` +
        unexpectedSameAttempt.map((artifact) => artifact.name).join(", "),
    );
  }

  const selected: { readonly family: KnownFamily; readonly artifact: GitHubArtifact }[] = [];
  for (const [canonicalName, family] of expectedByName) {
    const matches = familyArtifacts.filter((artifact) => artifact.name === canonicalName);
    assert.equal(
      matches.length,
      1,
      `Expected exactly 1 artifact named "${canonicalName}", found ${matches.length}. ` +
        "Partial 'Re-run failed jobs' mixes run_attempt identities; re-run all jobs or trigger a fresh workflow run.",
    );
    const artifact = matches[0]!;
    assert.equal(artifact.expired, false, `Artifact "${canonicalName}" is expired`);
    assert.ok(
      typeof artifact.digest === "string" && SHA256_DIGEST_PATTERN.test(artifact.digest),
      `Artifact "${canonicalName}" (${artifact.id}) is missing a valid sha256 digest: ${String(artifact.digest)}`,
    );
    selected.push({ family, artifact });
  }
  return selected;
}

function findZipEndOfCentralDirectory(bytes: Uint8Array, view: DataView): number {
  assert.ok(bytes.byteLength >= ZIP_EOCD_MIN_BYTES, "Archive is too small to be a valid ZIP");
  const minOffset = Math.max(0, bytes.byteLength - ZIP_EOCD_MIN_BYTES - ZIP_EOCD_MAX_COMMENT);
  for (let offset = bytes.byteLength - ZIP_EOCD_MIN_BYTES; offset >= minOffset; offset -= 1) {
    if (view.getUint32(offset, true) !== ZIP_EOCD_SIGNATURE) continue;
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + ZIP_EOCD_MIN_BYTES + commentLength === bytes.byteLength) return offset;
  }
  throw new Error("ZIP archive is missing End of Central Directory record");
}

function normalizeAndValidateZipEntryName(rawName: string): {
  readonly normalized: string;
  readonly isDirEntry: boolean;
} {
  assert.ok(rawName.length > 0, "ZIP archive contains an empty entry name");
  assert.ok(!rawName.includes("\0"), `ZIP entry contains NUL byte: ${rawName}`);
  assert.ok(!rawName.startsWith("/"), `ZIP entry must be relative: ${rawName}`);
  assert.ok(!rawName.includes("\\"), `ZIP entry contains backslash: ${rawName}`);
  const isDirEntry = rawName.endsWith("/");
  const trimmed = isDirEntry ? rawName.slice(0, -1) : rawName;
  assert.ok(trimmed.length > 0, `ZIP entry resolves to empty path: ${rawName}`);
  const segments = trimmed.split("/");
  for (const segment of segments) {
    assert.ok(
      segment.length > 0 && segment !== "." && segment !== "..",
      `ZIP entry contains unsafe path segment "${segment}": ${rawName}`,
    );
  }
  return { normalized: segments.join("/"), isDirEntry };
}

function assertZipMemberTypeSafe(
  rawName: string,
  versionMadeBy: number,
  externalAttrs: number,
  isDirEntry: boolean,
): void {
  const hostOs = versionMadeBy >>> 8;
  if (hostOs !== ZIP_HOST_UNIX) return;
  const unixMode = (externalAttrs >>> 16) & UNIX_FILE_TYPE_MASK;
  if (unixMode === 0) return;
  if (unixMode === UNIX_TYPE_SYMLINK) {
    throw new Error(`ZIP archive contains symlink entry: ${rawName}`);
  }
  if (unixMode === UNIX_TYPE_DIR) {
    assert.ok(isDirEntry, `ZIP directory entry must end with "/": ${rawName}`);
    return;
  }
  assert.equal(
    unixMode,
    UNIX_TYPE_REG,
    `ZIP archive contains unsupported special file type 0o${unixMode.toString(8)}: ${rawName}`,
  );
}

export function verifyZipArchiveBytes(
  bytes: Uint8Array,
  expectedDigest?: string,
): readonly string[] {
  if (expectedDigest !== undefined) {
    assert.ok(
      SHA256_DIGEST_PATTERN.test(expectedDigest),
      `Invalid expected artifact digest: ${expectedDigest}`,
    );
    const actualDigest = `sha256:${sha256Hex(bytes)}`;
    assert.equal(
      actualDigest,
      expectedDigest,
      `Artifact ZIP digest mismatch: got ${actualDigest}, expected ${expectedDigest}`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findZipEndOfCentralDirectory(bytes, view);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);
  assert.ok(totalEntries > 0, "ZIP archive contains zero entries");
  assert.ok(
    totalEntries !== 0xffff && centralDirOffset !== 0xffffffff,
    "ZIP64 bundles are unsupported",
  );
  assert.ok(
    centralDirOffset + centralDirSize <= eocdOffset,
    "ZIP central directory extends past EOCD",
  );

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const seenRaw = new Set<string>();
  const seenNormalized = new Set<string>();
  const members: string[] = [];
  let cursor = centralDirOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    assert.ok(
      cursor + ZIP_CD_HEADER_BYTES <= centralDirOffset + centralDirSize,
      "Truncated ZIP central directory header",
    );
    assert.equal(
      view.getUint32(cursor, true),
      ZIP_CD_SIGNATURE,
      "Invalid ZIP central directory signature",
    );
    const versionMadeBy = view.getUint16(cursor + 4, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttrs = view.getUint32(cursor + 38, true);
    const nameStart = cursor + ZIP_CD_HEADER_BYTES;
    const nameEnd = nameStart + nameLen;
    assert.ok(nameEnd <= centralDirOffset + centralDirSize, "Truncated ZIP entry filename");
    const rawName = decoder.decode(bytes.subarray(nameStart, nameEnd));
    assert.ok(!seenRaw.has(rawName), `ZIP archive contains duplicate entry: ${rawName}`);
    seenRaw.add(rawName);
    const { normalized, isDirEntry } = normalizeAndValidateZipEntryName(rawName);
    assert.ok(
      !seenNormalized.has(normalized),
      `ZIP archive contains colliding normalized path "${normalized}" (${rawName})`,
    );
    seenNormalized.add(normalized);
    assertZipMemberTypeSafe(rawName, versionMadeBy, externalAttrs, isDirEntry);
    members.push(normalized);
    cursor = nameEnd + extraLen + commentLen;
  }
  assert.equal(
    cursor,
    centralDirOffset + centralDirSize,
    "Trailing unread bytes in ZIP central directory",
  );
  return members;
}

export async function listAllRunArtifacts(
  repo: string,
  runId: string,
  token: string,
): Promise<GitHubArtifact[]> {
  const results: GitHubArtifact[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const url = `https://api.github.com/repos/${repo}/actions/runs/${runId}/artifacts?per_page=100&page=${page}`;
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    assert.ok(response.ok, `GitHub artifacts API failed (${response.status}): ${url}`);
    const payload = (await response.json()) as ArtifactsResponse;
    results.push(...payload.artifacts);
    if (results.length >= payload.total_count || payload.artifacts.length === 0) return results;
  }
  throw new Error(`Exceeded 100 pages enumerating artifacts for ${repo} run ${runId}`);
}

function assertExtractedTreeContainsNoSymlinks(rootDir: string): void {
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current)) {
      const fullPath = join(current, entry);
      const stat = lstatSync(fullPath);
      assert.ok(!stat.isSymbolicLink(), `Extracted artifact contains symlink: ${fullPath}`);
      if (stat.isDirectory()) stack.push(fullPath);
    }
  }
}

export async function downloadAndExtractSingleArtifact(
  artifact: GitHubArtifact,
  token: string,
  targetDir: string,
): Promise<{
  readonly artifactId: number;
  readonly artifactName: string;
  readonly zipDigest: string;
  readonly zipBytes: number;
}> {
  const expectedDigest = artifact.digest;
  assert.ok(
    typeof expectedDigest === "string" && SHA256_DIGEST_PATTERN.test(expectedDigest),
    `Missing verified sha256 digest for artifact ${artifact.name}`,
  );
  const response = await fetch(artifact.archive_download_url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  assert.ok(
    response.ok,
    `Failed to download artifact ${artifact.name} (${artifact.id}): HTTP ${response.status}`,
  );
  const bytes = new Uint8Array(await response.arrayBuffer());
  verifyZipArchiveBytes(bytes, expectedDigest);

  const scratch = mkdtempSync(join(tmpdir(), "waffle-artifact-"));
  try {
    const zipPath = join(scratch, "artifact.zip");
    await Bun.write(zipPath, bytes);
    rmSync(targetDir, { recursive: true, force: true });
    mkdirSync(targetDir, { recursive: true });
    execFileSync("unzip", ["-q", "-n", zipPath, "-d", targetDir], { stdio: "pipe" });
    assertExtractedTreeContainsNoSymlinks(targetDir);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return {
    artifactId: artifact.id,
    artifactName: artifact.name,
    zipDigest: expectedDigest,
    zipBytes: bytes.byteLength,
  };
}

async function downloadAndExtractArtifact(
  family: KnownFamily,
  artifact: GitHubArtifact,
  token: string,
  targetDir: string,
): Promise<DownloadedFamilyArtifactRecord> {
  const extracted = await downloadAndExtractSingleArtifact(artifact, token, targetDir);
  return { family, ...extracted };
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  assert.ok(token, "GITHUB_TOKEN with actions:read is required to enumerate run artifacts");

  const allArtifacts = await listAllRunArtifacts(args.repo, args.runId, token);
  const selected = selectAttemptFamilyArtifacts(allArtifacts, args);
  const wanted = new Set<KnownFamily>(args.downloadFamilies);
  const toDownload = selected.filter((entry) => wanted.has(entry.family));
  assert.ok(toDownload.length > 0, "No family artifacts selected for download");

  mkdirSync(args.destDir, { recursive: true });
  const downloaded: DownloadedFamilyArtifactRecord[] = [];
  for (const { family, artifact } of toDownload) {
    downloaded.push(
      await downloadAndExtractArtifact(family, artifact, token, join(args.destDir, family)),
    );
  }
  const receipt: FamilyDownloadReceipt = {
    schema: DOWNLOAD_RECEIPT_SCHEMA,
    repo: args.repo,
    runId: args.runId,
    runAttempt: args.runAttempt,
    sha: args.sha,
    artifacts: downloaded,
  };
  writeFileSync(
    join(args.destDir, DOWNLOAD_RECEIPT_FILENAME),
    `${JSON.stringify(receipt, null, 2)}\n`,
  );
  console.log(JSON.stringify(receipt));
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url;

if (isEntrypoint) {
  await main();
}
