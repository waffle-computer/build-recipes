import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertNoSymlinkPath,
  readCacheFileSafe,
  readCommittedSdkLock,
  sha256Hex,
  writeCacheFileAtomic,
} from "../tools/runtime-bootstrap.ts";
import { deriveWafflifyReleaseUrl } from "../tools/sdk-lock.ts";
import {
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
  verifyWafflifyBinaryAbi,
  type ResolvedWafflifyCli,
} from "../tools/wafflify-cli.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

function disposePreservingPrimaryError(dispose: () => void, primaryError: unknown): void {
  try {
    dispose();
  } catch (cleanupError) {
    if (primaryError !== undefined) return;
    throw cleanupError;
  }
}

export type DownloadSdkArchivesOptions = {
  readonly repoRoot?: string;
  readonly cacheDir: string;
  readonly fetchImpl?: typeof fetch;
  readonly githubToken?: string;
};

async function ensureCachedArchive(params: {
  readonly archiveDir: string;
  readonly filename: string;
  readonly url: string;
  readonly expectedBytes: number;
  readonly expectedSha256: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl: typeof fetch;
}): Promise<boolean> {
  const existing = readCacheFileSafe(join(params.archiveDir, params.filename));
  if (
    existing &&
    existing.byteLength === params.expectedBytes &&
    sha256Hex(existing) === params.expectedSha256
  ) {
    return false;
  }
  const response = await params.fetchImpl(params.url, {
    headers: params.headers,
    redirect: "follow",
  });
  if (!response.ok) {
    throw new Error(`Failed to download ${params.url}: HTTP ${response.status}`);
  }
  const downloaded = new Uint8Array(await response.arrayBuffer());
  if (downloaded.byteLength !== params.expectedBytes) {
    throw new Error(
      `Downloaded ${params.filename} size ${downloaded.byteLength} !== locked ${params.expectedBytes}`,
    );
  }
  const actualSha = sha256Hex(downloaded);
  if (actualSha !== params.expectedSha256) {
    throw new Error(
      `Downloaded ${params.filename} sha256 ${actualSha} !== locked ${params.expectedSha256}`,
    );
  }
  writeCacheFileAtomic(params.archiveDir, params.filename, downloaded);
  return true;
}

/**
 * Download the digest-checked runtime tarball and wafflify release archive into `cacheDir/archives`
 * without importing `@waffle-os/runtime` or executing any binary.
 */
export async function downloadPinnedSdkArchives(options: DownloadSdkArchivesOptions): Promise<{
  readonly runtimeDownloaded: boolean;
  readonly wafflifyDownloaded: boolean;
}> {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const lock = readCommittedSdkLock(repoRoot);
  const archiveDir = join(options.cacheDir, "archives");
  const fetchImpl = options.fetchImpl ?? fetch;
  const runtimeFilename = `runtime-${lock.runtime.version}-${lock.runtime.sha256}.tgz`;
  const wafflifyFilename = `${lock.wafflify.sha256}-${lock.wafflify.filename}`;
  const wafflifyUrl = deriveWafflifyReleaseUrl(lock.wafflify.tag, lock.wafflify.filename);
  const token = options.githubToken ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;

  const runtimeDownloaded = await ensureCachedArchive({
    archiveDir,
    filename: runtimeFilename,
    url: lock.runtime.url,
    expectedBytes: lock.runtime.bytes,
    expectedSha256: lock.runtime.sha256,
    fetchImpl,
  });
  const wafflifyDownloaded = await ensureCachedArchive({
    archiveDir,
    filename: wafflifyFilename,
    url: wafflifyUrl,
    expectedBytes: lock.wafflify.bytes,
    expectedSha256: lock.wafflify.sha256,
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    fetchImpl,
  });
  return { runtimeDownloaded, wafflifyDownloaded };
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function createOfflineRejectFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    throw new Error(`Network fetch forbidden in --offline mode: ${requestUrl(input)}`);
  }) as unknown as typeof fetch;
}

export type ProvisionWafflifyOptions = {
  readonly repoRoot?: string;
  readonly cacheDir: string;
  readonly outDir: string;
  readonly githubEnv?: string;
  readonly offline?: boolean;
  readonly resolveCli?: () => Promise<ResolvedWafflifyCli>;
  readonly verifyAbi?: typeof verifyWafflifyBinaryAbi;
};

export async function provisionVerifiedWafflify(options: ProvisionWafflifyOptions): Promise<{
  readonly executablePath: string;
  readonly binarySha256: string;
  readonly abi: { readonly abi_revision: number; readonly fork_profile: string };
}> {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const offlineFetch = options.offline ? createOfflineRejectFetch() : undefined;
  const resolved = options.resolveCli
    ? await options.resolveCli()
    : await (async () => {
        const lock = readCommittedSdkLock(repoRoot);
        const sdk = await verifyAndLoadInstalledSdk(repoRoot, lock, {
          cacheDir: options.cacheDir,
          ...(offlineFetch ? { fetch: offlineFetch } : {}),
        });
        return await resolvePinnedWafflifyCli(lock, sdk.tooling, {
          cacheDir: options.cacheDir,
          ...(offlineFetch ? { fetch: offlineFetch } : {}),
        });
      })();
  const verifyAbi = options.verifyAbi ?? verifyWafflifyBinaryAbi;
  let primaryError: unknown;
  try {
    assertNoSymlinkPath(options.outDir);
    mkdirSync(options.outDir, { recursive: true });
    const destination = join(options.outDir, "wafflify");
    assertNoSymlinkPath(destination);
    const verifiedBytes = readFileSync(resolved.executablePath);
    const tempPath = join(
      options.outDir,
      `.wafflify.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
    );
    try {
      writeFileSync(tempPath, verifiedBytes, { flag: "wx", mode: 0o755 });
      chmodSync(tempPath, 0o755);
      renameSync(tempPath, destination);
    } catch (error) {
      rmSync(tempPath, { force: true });
      throw error;
    }
    const actualSha = sha256Hex(readFileSync(destination));
    if (actualSha !== resolved.binarySha256) {
      throw new Error(
        `Exported wafflify digest ${actualSha} !== verified ${resolved.binarySha256}`,
      );
    }
    const abi = await verifyAbi(destination);
    if (options.githubEnv) {
      appendFileSync(options.githubEnv, `WAFFLIFY_CLI=${destination}\n`, "utf8");
    }
    return { executablePath: destination, binarySha256: resolved.binarySha256, abi };
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    disposePreservingPrimaryError(resolved.dispose, primaryError);
  }
}

async function runCli(argv: readonly string[]): Promise<void> {
  const cacheDir = flagValue(argv, "--cache-dir") ?? join(REPO_ROOT, ".waffle-cache", "sdk");
  if (argv.includes("--download-only")) {
    const result = await downloadPinnedSdkArchives({ cacheDir });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const offline = argv.includes("--offline");
  if (offline && (process.env.GITHUB_TOKEN || process.env.GH_TOKEN)) {
    throw new Error("--offline mode must not run with GITHUB_TOKEN or GH_TOKEN set");
  }
  const outDir =
    flagValue(argv, "--out-dir") ??
    join(tmpdir(), `waffle-wafflify-bin-${process.pid}-${Date.now()}`);
  const githubEnv = flagValue(argv, "--github-env");
  const result = await provisionVerifiedWafflify({ cacheDir, outDir, githubEnv, offline });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url;

if (isEntrypoint) {
  await runCli(process.argv.slice(2));
}
