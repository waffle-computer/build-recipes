import assert from "node:assert/strict"
import { releaseDownload } from "@waffle-os/runtime/tooling"
import { readPinnedUpstreamArchive, sha256Hex } from "../runtime-bootstrap.ts"
import type { PinnedUpstreamArchive } from "./upstream-archives.ts"

const GNU_ARCHIVE_ORIGIN = "https://ftp.gnu.org/gnu/"

/** Tried in order, and only while the origin is unreachable. The pin decides what is accepted. */
const GNU_ARCHIVE_MIRRORS = [
  "https://mirrors.edge.kernel.org/gnu/",
  "https://ftp.fau.de/gnu/",
  "https://gnu.mirror.constant.com/",
] as const

const DOWNLOAD_TIMEOUT_MS = 120_000
/** How long a host with mirrors behind it may take to answer before the next one is tried. */
const MIRRORED_RESPONSE_TIMEOUT_MS = 20_000
const FIRST_SERVER_ERROR_STATUS = 500

type DownloadAttempt =
  | { readonly bytes: Uint8Array }
  | { readonly failure: string; readonly unavailable: boolean }

export interface ArchiveDownloadOptions {
  readonly responseTimeoutMs?: number
}

/** The pinned URL, followed by the same path on each GNU mirror when the pin is on ftp.gnu.org. */
export function archiveDownloadUrls(url: string): readonly string[] {
  if (!url.startsWith(GNU_ARCHIVE_ORIGIN)) return [url]
  const path = url.slice(GNU_ARCHIVE_ORIGIN.length)
  return [url].concat(GNU_ARCHIVE_MIRRORS.map((mirror) => `${mirror}${path}`))
}

async function requestBytes(url: string, responseTimeoutMs: number): Promise<DownloadAttempt> {
  const unanswered = new AbortController()
  const timer = setTimeout(
    () => unanswered.abort(new Error(`no response within ${responseTimeoutMs} ms`)),
    responseTimeoutMs,
  )
  try {
    const response = await releaseDownload(url, {
      signal: AbortSignal.any([unanswered.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
    })
    clearTimeout(timer)
    if (response.ok) return { bytes: new Uint8Array(await response.arrayBuffer()) }
    return {
      failure: `HTTP ${response.status}`,
      unavailable: response.status >= FIRST_SERVER_ERROR_STATUS,
    }
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error), unavailable: true }
  } finally {
    clearTimeout(timer)
  }
}

function assertPinnedBytes(archive: PinnedUpstreamArchive, url: string, bytes: Uint8Array): void {
  assert.equal(bytes.byteLength, archive.bytes, `${archive.label} archive size mismatch: ${url}`)
  assert.equal(
    sha256Hex(bytes),
    archive.sha256,
    `${archive.label} archive SHA-256 mismatch: ${url}`,
  )
}

/** Downloads a pinned archive and refuses any bytes that differ from its size and SHA-256. */
export async function downloadPinnedArchive(
  archive: PinnedUpstreamArchive,
  options: ArchiveDownloadOptions = {},
): Promise<Uint8Array> {
  const urls = archiveDownloadUrls(archive.url)
  const defaultTimeout = urls.length > 1 ? MIRRORED_RESPONSE_TIMEOUT_MS : DOWNLOAD_TIMEOUT_MS
  const failures: string[] = []
  for (const url of urls) {
    const attempt = await requestBytes(url, options.responseTimeoutMs ?? defaultTimeout)
    if ("bytes" in attempt) {
      assertPinnedBytes(archive, url, attempt.bytes)
      return attempt.bytes
    }
    failures.push(`${url}: ${attempt.failure}`)
    console.error(`${archive.label} archive download failed: ${url}: ${attempt.failure}`)
    if (!attempt.unavailable) break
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
