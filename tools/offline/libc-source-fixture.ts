import { join } from "node:path";
import { readCacheFileSafe, sha256Hex, writeCacheFileAtomic } from "../runtime-bootstrap.ts";
import type { VerifiedInstalledSdk } from "../wafflify-cli.ts";

/** An archive of a release, from the SDK cache or downloaded into it. */
export async function fetchCachedArchive(
  sdk: VerifiedInstalledSdk,
  cacheDir: string,
  url: string,
  assetName: string,
  expectedSha256: string,
): Promise<Uint8Array> {
  const archiveDir = join(cacheDir, "archives");
  const filename = `${expectedSha256}-${assetName}`;
  const cached = readCacheFileSafe(join(archiveDir, filename));
  if (cached && sha256Hex(cached) === expectedSha256) return cached;
  const response = await sdk.tooling.releaseDownload(url, { expectedSha256 });
  if (!response.ok) throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  writeCacheFileAtomic(archiveDir, filename, bytes);
  return bytes;
}

/** The source of the wasi-libc that the installed runtime pins. */
export function fetchLibcSource(sdk: VerifiedInstalledSdk, cacheDir: string): Promise<Uint8Array> {
  const pin = sdk.tooling.readWasiLibcPin(sdk.inputs.root);
  return fetchCachedArchive(sdk, cacheDir, pin.sourceUrl, pin.sourceAsset, pin.sourceSha256);
}
