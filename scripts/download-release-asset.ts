import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  readCommittedSdkLock,
  sha256Hex,
  writeCacheFileAtomic,
} from "../tools/runtime-bootstrap.ts";
import { verifyAndLoadInstalledSdk } from "../tools/wafflify-cli.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const HEX_64 = /^[0-9a-f]{64}$/;

export async function downloadVerifiedReleaseAsset(options: {
  readonly url: string;
  readonly destination: string;
  readonly expectedSha256: string;
  readonly cacheDir?: string;
  readonly repoRoot?: string;
}): Promise<{ readonly path: string; readonly bytes: number; readonly sha256: string }> {
  assert.ok(
    options.url.startsWith("https://"),
    `Release asset URL must use https://: ${options.url}`,
  );
  assert.ok(HEX_64.test(options.expectedSha256), "expectedSha256 must be lowercase 64-hex");
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const lock = readCommittedSdkLock(repoRoot);
  const sdk = await verifyAndLoadInstalledSdk(repoRoot, lock, { cacheDir: options.cacheDir });
  const response = await sdk.tooling.releaseDownload(options.url, {
    expectedSha256: options.expectedSha256,
  });
  if (!response.ok) {
    throw new Error(
      `Failed to download ${options.url}: HTTP ${response.status} ${response.statusText}`,
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actualSha = sha256Hex(bytes);
  assert.equal(
    actualSha,
    options.expectedSha256,
    `Downloaded asset sha256 ${actualSha} !== expected ${options.expectedSha256}`,
  );
  const resolvedDest = resolve(options.destination);
  writeCacheFileAtomic(dirname(resolvedDest), basename(resolvedDest), bytes);
  return { path: resolvedDest, bytes: bytes.byteLength, sha256: actualSha };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url;

if (isEntrypoint) {
  const [url, destination, expectedSha256] = process.argv.slice(2);
  assert.ok(
    url && destination && expectedSha256,
    "Usage: bun scripts/download-release-asset.ts <url> <destination> <expected-sha256>",
  );
  const result = await downloadVerifiedReleaseAsset({
    url,
    destination,
    expectedSha256,
    cacheDir: resolve(REPO_ROOT, ".waffle-cache", "sdk"),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
