import { releaseDownload } from "@waffle-os/runtime/tooling"
import { readPinnedUpstreamArchive, sha256Hex } from "../runtime-bootstrap.ts"
import type { PinnedUpstreamArchive } from "./upstream-archives.ts"

const BLENDER_ARCHIVE_ORIGIN = "https://download.blender.org/"
const BLENDER_ARCHIVE_MIRRORS = [
  "https://ftp.halifax.rwth-aachen.de/blender/",
  "https://mirrors.ocf.berkeley.edu/blender/",
]
const GNU_ARCHIVE_ORIGIN = "https://ftp.gnu.org/gnu/"

/** Tried in order once the origin fails to serve the archive. The pin decides what is accepted. */
const GNU_ARCHIVE_MIRRORS = [
  "https://mirrors.edge.kernel.org/gnu/",
  "https://ftp.fau.de/gnu/",
  "https://gnu.mirror.constant.com/",
] as const

const DOWNLOAD_TIMEOUT_MS = 120_000
/** How long a host with mirrors behind it may take to answer before the next one is tried. */
const MIRRORED_RESPONSE_TIMEOUT_MS = 20_000
const HTTP_NOT_FOUND = 404

type DownloadAttempt =
  | { readonly bytes: Uint8Array }
  | { readonly failure: string; readonly final: boolean }

export interface ArchiveDownloadOptions {
  readonly responseTimeoutMs?: number
  /** Limit for one host's whole answer, body included. */
  readonly downloadTimeoutMs?: number
}

type DownloadTimeouts = Required<ArchiveDownloadOptions>

const ARCHIVE_MIRRORS = new Map<string, readonly string[]>([
  [GNU_ARCHIVE_ORIGIN, GNU_ARCHIVE_MIRRORS],
  [BLENDER_ARCHIVE_ORIGIN, BLENDER_ARCHIVE_MIRRORS],
])

export function archiveDownloadUrls(url: string): readonly string[] {
  for (const [origin, mirrors] of ARCHIVE_MIRRORS) {
    if (!url.startsWith(origin)) continue
    const path = url.slice(origin.length)
    return [url].concat(mirrors.map((base) => base + path))
  }
  return [url]
}

async function requestArchive(
  url: string,
  { responseTimeoutMs, downloadTimeoutMs }: DownloadTimeouts,
): Promise<Response> {
  const unanswered = new AbortController()
  const timer = setTimeout(
    () => unanswered.abort(new Error(`no response within ${responseTimeoutMs} ms`)),
    responseTimeoutMs,
  )
  try {
    return await releaseDownload(url, {
      signal: AbortSignal.any([unanswered.signal, AbortSignal.timeout(downloadTimeoutMs)]),
    })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * One host's answer. Most failures say something about the host, so the next one is tried. Two are
 * final: the origin not having the file means the pin is wrong, and bytes of the pinned size with
 * another digest mean the archive was altered.
 */
async function attemptDownload(
  archive: PinnedUpstreamArchive,
  url: string,
  timeouts: DownloadTimeouts,
): Promise<DownloadAttempt> {
  const response = await requestArchive(url, timeouts)
  if (!response.ok) {
    const final = url === archive.url && response.status === HTTP_NOT_FOUND
    return { failure: `HTTP ${response.status}`, final }
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.byteLength !== archive.bytes) {
    const failure = `size mismatch: expected ${archive.bytes} bytes, got ${bytes.byteLength}`
    return { failure, final: false }
  }
  const digest = sha256Hex(bytes)
  if (digest !== archive.sha256) {
    return { failure: `SHA-256 mismatch: expected ${archive.sha256}, got ${digest}`, final: true }
  }
  return { bytes }
}

function connectionFailure(error: unknown): DownloadAttempt {
  return { failure: error instanceof Error ? error.message : String(error), final: false }
}

/** Downloads a pinned archive and refuses any bytes that differ from its size and SHA-256. */
export async function downloadPinnedArchive(
  archive: PinnedUpstreamArchive,
  options: ArchiveDownloadOptions = {},
): Promise<Uint8Array> {
  const urls = archiveDownloadUrls(archive.url)
  const timeouts: DownloadTimeouts = {
    responseTimeoutMs: urls.length > 1 ? MIRRORED_RESPONSE_TIMEOUT_MS : DOWNLOAD_TIMEOUT_MS,
    downloadTimeoutMs: DOWNLOAD_TIMEOUT_MS,
    ...options,
  }
  const failures: string[] = []
  for (const url of urls) {
    const attempt = await attemptDownload(archive, url, timeouts).catch(connectionFailure)
    if ("bytes" in attempt) return attempt.bytes
    failures.push(`${url}: ${attempt.failure}`)
    console.error(`${archive.label} archive download failed: ${url}: ${attempt.failure}`)
    if (attempt.final) break
  }
  throw new Error(`${archive.label} archive download failed:\n${failures.join("\n")}`)
}

/** The archive from WAFFLE_UPSTREAM_ARCHIVE_DIR, which never falls back to the network, or a download. */
export async function readOrDownloadPinnedArchive(
  archive: PinnedUpstreamArchive,
): Promise<Uint8Array> {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) return readPinnedUpstreamArchive(archiveDir, archive)
  return downloadPinnedArchive(archive)
}
