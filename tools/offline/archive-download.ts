import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { releaseDownload } from "@waffle-os/runtime/tooling";
import {
  readCacheFileSafe,
  readPinnedUpstreamArchive,
  sha256Hex,
  writeCacheFileAtomic,
} from "../runtime-bootstrap.ts";
import { cachedUpstreamArchiveFilename, type PinnedUpstreamArchive } from "./upstream-archives.ts";

const BLENDER_ARCHIVE_ORIGIN = "https://download.blender.org/";
const BLENDER_ARCHIVE_MIRRORS = [
  "https://ftp.halifax.rwth-aachen.de/blender/",
  "https://mirrors.ocf.berkeley.edu/blender/",
];
const GNU_ARCHIVE_ORIGIN = "https://ftp.gnu.org/gnu/";

/** Tried in order once the origin fails to serve the archive. The pin decides what is accepted. */
const GNU_ARCHIVE_MIRRORS = [
  "https://mirrors.edge.kernel.org/gnu/",
  "https://ftp.fau.de/gnu/",
  "https://gnu.mirror.constant.com/",
] as const;

const DOWNLOAD_TIMEOUT_MS = 120_000;
/** How long a host with mirrors behind it may take to answer before the next one is tried. */
const MIRRORED_RESPONSE_TIMEOUT_MS = 20_000;
const MAX_RETRIES = 3;
/** Doubles with each retry. */
const FIRST_RETRY_PAUSE_MS = 1_000;
const HTTP_STATUS = { NOT_FOUND: 404, TOO_MANY_REQUESTS: 429, SERVER_ERRORS: 500 } as const;

const FAILURE = {
  /** The same request may succeed a moment later. */
  TRANSIENT: "transient",
  /** Says something about this host only. */
  HOST: "host",
  /** No host can serve the pinned bytes. */
  FINAL: "final",
} as const;

interface DownloadFailure {
  readonly failure: string;
  readonly kind: (typeof FAILURE)[keyof typeof FAILURE];
}

type DownloadAttempt = { readonly bytes: Uint8Array } | DownloadFailure;

export interface ArchiveDownloadOptions {
  readonly responseTimeoutMs?: number;
  /** Limit for one host's whole answer, body included. */
  readonly downloadTimeoutMs?: number;
  readonly firstRetryPauseMs?: number;
}

type DownloadSettings = Required<ArchiveDownloadOptions>;

const ARCHIVE_MIRRORS = new Map<string, readonly string[]>([
  [GNU_ARCHIVE_ORIGIN, GNU_ARCHIVE_MIRRORS],
  [BLENDER_ARCHIVE_ORIGIN, BLENDER_ARCHIVE_MIRRORS],
]);

export function archiveDownloadUrls(url: string): readonly string[] {
  for (const [origin, mirrors] of ARCHIVE_MIRRORS) {
    if (!url.startsWith(origin)) continue;
    const path = url.slice(origin.length);
    return [url].concat(mirrors.map((base) => base + path));
  }
  return [url];
}

async function requestArchive(
  url: string,
  { responseTimeoutMs, downloadTimeoutMs }: DownloadSettings,
): Promise<Response> {
  const unanswered = new AbortController();
  const timer = setTimeout(
    () => unanswered.abort(new Error(`no response within ${responseTimeoutMs} ms`)),
    responseTimeoutMs,
  );
  try {
    return await releaseDownload(url, {
      signal: AbortSignal.any([unanswered.signal, AbortSignal.timeout(downloadTimeoutMs)]),
    });
  } finally {
    clearTimeout(timer);
  }
}

function statusFailure(status: number, isOrigin: boolean): DownloadFailure {
  const failure = `HTTP ${status}`;
  if (isOrigin && status === HTTP_STATUS.NOT_FOUND) return { failure, kind: FAILURE.FINAL };
  const transient = status === HTTP_STATUS.TOO_MANY_REQUESTS || status >= HTTP_STATUS.SERVER_ERRORS;
  return { failure, kind: transient ? FAILURE.TRANSIENT : FAILURE.HOST };
}

/**
 * One host's answer. Most failures say something about the host, so the next one is tried. Two are
 * final: the origin not having the file means the pin is wrong, and bytes of the pinned size with
 * another digest mean the archive was altered.
 */
async function attemptDownload(
  archive: PinnedUpstreamArchive,
  url: string,
  settings: DownloadSettings,
): Promise<DownloadAttempt> {
  const response = await requestArchive(url, settings);
  if (!response.ok) return statusFailure(response.status, url === archive.url);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== archive.bytes) {
    const failure = `size mismatch: expected ${archive.bytes} bytes, got ${bytes.byteLength}`;
    return { failure, kind: FAILURE.HOST };
  }
  const digest = sha256Hex(bytes);
  if (digest !== archive.sha256) {
    const failure = `SHA-256 mismatch: expected ${archive.sha256}, got ${digest}`;
    return { failure, kind: FAILURE.FINAL };
  }
  return { bytes };
}

/** Fetch reports a connection error as a TypeError. A passed deadline is not one, and is not retried. */
function thrownFailure(error: unknown): DownloadFailure {
  return {
    failure: error instanceof Error ? error.message : String(error),
    kind: error instanceof TypeError ? FAILURE.TRANSIENT : FAILURE.HOST,
  };
}

async function askHost(
  archive: PinnedUpstreamArchive,
  url: string,
  settings: DownloadSettings,
  retries: number,
): Promise<DownloadAttempt> {
  for (let retry = 0; ; retry += 1) {
    const attempt = await attemptDownload(archive, url, settings).catch(thrownFailure);
    if ("bytes" in attempt) return attempt;
    console.error(`${archive.label} archive download failed: ${url}: ${attempt.failure}`);
    if (attempt.kind !== FAILURE.TRANSIENT || retry === retries) return attempt;
    await sleep(settings.firstRetryPauseMs * 2 ** retry);
  }
}

/**
 * Downloads a pinned archive and refuses any bytes that differ from its size and SHA-256. A host
 * with a mirror behind it is asked once. The last host gets the retries.
 */
export async function downloadPinnedArchive(
  archive: PinnedUpstreamArchive,
  options: ArchiveDownloadOptions = {},
): Promise<Uint8Array> {
  const urls = archiveDownloadUrls(archive.url);
  const downloadTimeoutMs = archive.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const settings: DownloadSettings = {
    responseTimeoutMs: urls.length > 1 ? MIRRORED_RESPONSE_TIMEOUT_MS : downloadTimeoutMs,
    downloadTimeoutMs,
    firstRetryPauseMs: FIRST_RETRY_PAUSE_MS,
    ...options,
  };
  const failures: string[] = [];
  for (const url of urls) {
    const attempt = await askHost(archive, url, settings, url === urls.at(-1) ? MAX_RETRIES : 0);
    if ("bytes" in attempt) return attempt.bytes;
    failures.push(`${url}: ${attempt.failure}`);
    if (attempt.kind === FAILURE.FINAL) break;
  }
  throw new Error(`${archive.label} archive download failed:\n${failures.join("\n")}`);
}

/** The archive in the folder, or nothing if it is missing or differs from its pin. Refuses a symlink. */
function readMatchingArchive(archive: PinnedUpstreamArchive, dir: string): Uint8Array | undefined {
  const bytes = readCacheFileSafe(join(dir, cachedUpstreamArchiveFilename(archive.sha256)));
  const matches = bytes?.byteLength === archive.bytes && sha256Hex(bytes) === archive.sha256;
  return matches ? bytes : undefined;
}

export const ARCHIVE_ORIGIN = {
  CACHE: "cache",
  /** Copied from the folder given as `reuseDir`. */
  REUSED: "reused",
  DOWNLOAD: "download",
} as const;

export interface CachedArchive {
  readonly path: string;
  readonly origin: (typeof ARCHIVE_ORIGIN)[keyof typeof ARCHIVE_ORIGIN];
}

/**
 * The archive's file in a download cache. A missing or damaged file is replaced from `reuseDir`,
 * another folder of pinned archives, and downloaded if that has no matching copy either.
 */
export async function ensureCachedArchive(
  archive: PinnedUpstreamArchive,
  cacheDir: string,
  reuseDir?: string,
): Promise<CachedArchive> {
  const fileName = cachedUpstreamArchiveFilename(archive.sha256);
  const path = join(cacheDir, fileName);
  if (readMatchingArchive(archive, cacheDir)) return { path, origin: ARCHIVE_ORIGIN.CACHE };
  const reused = reuseDir === undefined ? undefined : readMatchingArchive(archive, reuseDir);
  writeCacheFileAtomic(cacheDir, fileName, reused ?? (await downloadPinnedArchive(archive)));
  return { path, origin: reused ? ARCHIVE_ORIGIN.REUSED : ARCHIVE_ORIGIN.DOWNLOAD };
}

/** The archive from WAFFLE_UPSTREAM_ARCHIVE_DIR, which never falls back to the network, or a download. */
export async function readOrDownloadPinnedArchive(
  archive: PinnedUpstreamArchive,
): Promise<Uint8Array> {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR;
  if (archiveDir !== undefined) return readPinnedUpstreamArchive(archiveDir, archive);
  return downloadPinnedArchive(archive);
}
