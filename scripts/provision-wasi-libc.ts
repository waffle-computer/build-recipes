import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { WASI_THREADS_TARGET, wasiTarget, type WasiTarget } from "@waffle-os/runtime/tooling";
import {
  readCacheFileSafe,
  readCommittedSdkLock,
  sha256Hex,
  writeCacheFileAtomic,
} from "../tools/runtime-bootstrap.ts";
import {
  defaultSdkCacheDir,
  verifyAndLoadInstalledSdk,
  type VerifiedInstalledSdk,
} from "../tools/wafflify-cli.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DEFAULT_ARCHIVE_DIR = resolve(REPO_ROOT, ".waffle-cache", "wasi-libc", "archives");

const MODE = {
  DOWNLOAD_ONLY: "download-only",
  DOWNLOAD_ALL: "download-all",
  EXTRACT: "extract",
} as const;

type ProvisionMode = (typeof MODE)[keyof typeof MODE];

interface ProvisionArgs {
  readonly mode: ProvisionMode;
  readonly targets: readonly WasiTarget[];
  readonly archiveDir: string;
  readonly githubEnv?: string;
  /* Also provision the pinned C++ sysroot companion (libc++, libc++abi) for each target. */
  readonly cxx: boolean;
}

function parseTargets(raw: string): WasiTarget[] {
  const parts = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  assert.ok(parts.length > 0, "Specify at least one WASI target");
  const unique: WasiTarget[] = [];
  for (const part of parts) {
    assert.ok(
      part === wasiTarget || part === WASI_THREADS_TARGET,
      `Unsupported WASI target: ${part}`,
    );
    if (!unique.includes(part)) unique.push(part);
  }
  return unique;
}

function parseProvisionArgs(argv: readonly string[]): ProvisionArgs {
  let mode: ProvisionMode | undefined;
  let targets: WasiTarget[] = ["wasm32-wasip1"];
  let archiveDir = DEFAULT_ARCHIVE_DIR;
  let githubEnv: string | undefined;
  let cxx = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--download-only") mode = MODE.DOWNLOAD_ONLY;
    else if (arg === "--download-all") mode = MODE.DOWNLOAD_ALL;
    else if (arg === "--extract") mode = MODE.EXTRACT;
    else if (arg === "--target" || arg === "--targets") {
      const value = argv[++i];
      assert.ok(value, `Missing value for ${arg}`);
      targets = parseTargets(value);
    } else if (arg === "--archive-dir") {
      const value = argv[++i];
      assert.ok(value, "Missing value for --archive-dir");
      archiveDir = resolve(value);
    } else if (arg === "--cxx") {
      cxx = true;
    } else if (arg === "--github-env") {
      githubEnv = argv[++i];
      assert.ok(githubEnv, "Missing value for --github-env");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  assert.ok(mode, "Specify one of --download-only, --download-all, or --extract");
  return { mode, targets, archiveDir, githubEnv, cxx };
}

async function ensureCachedArchive(
  sdk: VerifiedInstalledSdk,
  archiveDir: string,
  url: string,
  assetName: string,
  expectedSha256: string,
): Promise<{ readonly cached: boolean; readonly archive: string }> {
  const fileName = `${expectedSha256}-${assetName}`;
  const cachedPath = join(archiveDir, fileName);
  const existing = readCacheFileSafe(cachedPath);
  if (existing && sha256Hex(existing) === expectedSha256) {
    return { cached: true, archive: cachedPath };
  }
  const response = await sdk.tooling.releaseDownload(url, { expectedSha256 });
  assert.ok(response.ok, `Failed to download ${url}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(sha256Hex(bytes), expectedSha256, `SHA-256 mismatch for ${assetName}`);
  writeCacheFileAtomic(archiveDir, fileName, bytes);
  return { cached: false, archive: cachedPath };
}

/* The installer reads the pinned archives from these paths instead of downloading them. */
const ARCHIVE_ENV = {
  C: "WAFFLE_WASI_LIBC_ARCHIVE",
  CXX: "WAFFLE_WASI_CXX_ARCHIVE",
} as const;

interface ExtractedArchives {
  readonly c: string;
  readonly cxx: string | undefined;
}

function verifiedCachedArchive(
  archiveDir: string,
  asset: { readonly asset: string; readonly sha256: string },
  label: string,
): string {
  const cachedPath = join(archiveDir, `${asset.sha256}-${asset.asset}`);
  const cached = readCacheFileSafe(cachedPath);
  assert.ok(cached, `Missing verified ${label} archive: ${cachedPath}`);
  assert.equal(sha256Hex(cached), asset.sha256, `Cached ${label} archive digest mismatch`);
  return cachedPath;
}

/* Installs one sysroot from verified local archives only: no token reaches the installer,
 * so a missing archive fails instead of downloading. */
function installSysroot(
  sdk: VerifiedInstalledSdk,
  target: WasiTarget,
  cpp: boolean,
  archives: ExtractedArchives,
): void {
  const env: NodeJS.ProcessEnv = { ...process.env, [ARCHIVE_ENV.C]: archives.c };
  if (cpp && archives.cxx) env[ARCHIVE_ENV.CXX] = archives.cxx;
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  const [command, commandArgs] = sdk.tooling.wasiSysrootCommand({
    root: REPO_ROOT,
    waffle: sdk.inputs.root,
    target,
    cpp,
    env,
  });
  execFileSync(command, commandArgs, { cwd: REPO_ROOT, env, stdio: "inherit" });
}

export interface PinnedLibcArchiveAsset {
  readonly url: string;
  readonly asset: string;
  readonly sha256: string;
}

export function downloadAllAssets(
  pin: ReturnType<VerifiedInstalledSdk["tooling"]["readWasiLibcPin"]>,
): readonly PinnedLibcArchiveAsset[] {
  const targets: readonly WasiTarget[] = [wasiTarget, WASI_THREADS_TARGET];
  const assets: PinnedLibcArchiveAsset[] = [
    { url: pin.sourceUrl, asset: pin.sourceAsset, sha256: pin.sourceSha256 },
  ];
  for (const target of targets) {
    const sysroot = pin.sysroots[target];
    const cxxSysroot = pin.cxxSysroots[target];
    assets.push(
      { url: sysroot.url, asset: sysroot.asset, sha256: sysroot.sha256 },
      { url: cxxSysroot.url, asset: cxxSysroot.asset, sha256: cxxSysroot.sha256 },
    );
  }
  return assets;
}

async function main(): Promise<void> {
  const args = parseProvisionArgs(process.argv.slice(2));
  const lock = readCommittedSdkLock(REPO_ROOT);
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, {
    cacheDir: defaultSdkCacheDir(REPO_ROOT),
  });
  const pin = sdk.tooling.readWasiLibcPin(sdk.inputs.root);

  if (args.mode === MODE.DOWNLOAD_ALL) {
    const assets = downloadAllAssets(pin);
    const results = [];
    for (const item of assets) {
      results.push(
        await ensureCachedArchive(sdk, args.archiveDir, item.url, item.asset, item.sha256),
      );
    }
    console.log(JSON.stringify({ archives: results }));
    return;
  }

  if (args.mode === MODE.DOWNLOAD_ONLY) {
    const source = await ensureCachedArchive(
      sdk,
      args.archiveDir,
      pin.sourceUrl,
      pin.sourceAsset,
      pin.sourceSha256,
    );
    const downloaded = [];
    for (const target of args.targets) {
      const sysroot = pin.sysroots[target];
      const result = await ensureCachedArchive(
        sdk,
        args.archiveDir,
        sysroot.url,
        sysroot.asset,
        sysroot.sha256,
      );
      downloaded.push({ target, ...result });
      if (!args.cxx) continue;
      const cxxSysroot = pin.cxxSysroots[target];
      const cxxResult = await ensureCachedArchive(
        sdk,
        args.archiveDir,
        cxxSysroot.url,
        cxxSysroot.asset,
        cxxSysroot.sha256,
      );
      downloaded.push({ target, cxx: true, ...cxxResult });
    }
    console.log(JSON.stringify({ source, targets: downloaded }));
    return;
  }

  // Wipe extracted sysroots once, then verify and extract every requested target afresh.
  const sysrootCacheDir = resolve(REPO_ROOT, ".build", "wasi-libc");
  rmSync(sysrootCacheDir, { recursive: true, force: true });

  const extracted = [];
  let singleArchives: ExtractedArchives | undefined;
  for (const target of args.targets) {
    const archives: ExtractedArchives = {
      c: verifiedCachedArchive(args.archiveDir, pin.sysroots[target], `wasi-libc ${target}`),
      cxx: args.cxx
        ? verifiedCachedArchive(args.archiveDir, pin.cxxSysroots[target], `wasi-cxx ${target}`)
        : undefined,
    };
    installSysroot(sdk, target, false, archives);
    if (archives.cxx) installSysroot(sdk, target, true, archives);
    singleArchives = archives;
    extracted.push({ target, extracted: true, archives });
  }

  if (args.githubEnv && args.targets.length === 1 && singleArchives) {
    appendFileSync(args.githubEnv, `${ARCHIVE_ENV.C}=${singleArchives.c}\n`, "utf8");
    if (singleArchives.cxx) {
      appendFileSync(args.githubEnv, `${ARCHIVE_ENV.CXX}=${singleArchives.cxx}\n`, "utf8");
    }
  }
  console.log(JSON.stringify({ targets: extracted }));
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url;

if (isEntrypoint) {
  await main();
}
