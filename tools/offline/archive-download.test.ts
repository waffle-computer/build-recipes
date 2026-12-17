import assert from "node:assert/strict"
import { afterEach, expect, test } from "bun:test"
import { sha256Hex } from "../runtime-bootstrap.ts"
import { archiveDownloadUrls, downloadPinnedArchive } from "./archive-download.ts"
import type { PinnedUpstreamArchive } from "./upstream-archives.ts"

const GNU_URL = "https://ftp.gnu.org/gnu/bash/bash-5.3.tar.gz"
const GITHUB_URL = "https://codeload.github.com/example/project/tar.gz/v1"
const PAYLOAD = new TextEncoder().encode("pinned archive bytes")

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function pin(url: string): PinnedUpstreamArchive {
  return { label: "fixture", url, sha256: sha256Hex(PAYLOAD), bytes: PAYLOAD.byteLength }
}

/** Answers each request from the handler and returns the URLs requested so far. */
function stubFetch(
  handler: (url: string, signal: AbortSignal) => Response | Promise<Response>,
): readonly string[] {
  const requested: string[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requested.push(url)
    assert.ok(init?.signal, "every download carries a deadline")
    return handler(url, init.signal)
  }) as unknown as typeof globalThis.fetch
  return requested
}

function neverAnswers(signal: AbortSignal): Promise<Response> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
}

test("GNU pins keep ftp.gnu.org first and map the same path onto every mirror", () => {
  const urls = archiveDownloadUrls(GNU_URL)
  expect(urls[0]).toBe(GNU_URL)
  expect(urls.length).toBeGreaterThan(2)
  for (const url of urls) expect(url).toMatch(/^https:\/\/.+\/bash\/bash-5\.3\.tar\.gz$/)
  expect(archiveDownloadUrls(GITHUB_URL)).toEqual([GITHUB_URL])
})

test("a reachable origin is the only host asked", async () => {
  const requested = stubFetch(() => new Response(PAYLOAD))
  expect(await downloadPinnedArchive(pin(GNU_URL))).toEqual(PAYLOAD)
  expect(requested).toEqual([GNU_URL])
})

test("connect errors, server errors and silence each move on to the next mirror", async () => {
  const [origin, first, second, third] = archiveDownloadUrls(GNU_URL)
  const requested = stubFetch((url, signal) => {
    if (url === origin) return neverAnswers(signal)
    if (url === first) throw new TypeError("Unable to connect")
    if (url === second) return new Response(null, { status: 503 })
    return new Response(PAYLOAD)
  })
  const bytes = await downloadPinnedArchive(pin(GNU_URL), { responseTimeoutMs: 10 })
  expect(bytes).toEqual(PAYLOAD)
  expect(requested).toEqual([origin, first, second, third] as string[])
})

test("a missing archive or wrong bytes fail without asking another mirror", async () => {
  const missing = stubFetch(() => new Response(null, { status: 404 }))
  await expect(downloadPinnedArchive(pin(GNU_URL))).rejects.toThrow(/HTTP 404/)
  expect(missing).toEqual([GNU_URL])

  const truncated = stubFetch(() => new Response(PAYLOAD.subarray(1)))
  await expect(downloadPinnedArchive(pin(GNU_URL))).rejects.toThrow(/size mismatch/)
  expect(truncated).toEqual([GNU_URL])
})

test("mirror bytes must match the pinned digest", async () => {
  const [origin, first] = archiveDownloadUrls(GNU_URL)
  const tampered = PAYLOAD.map((byte) => byte ^ 0xff)
  const requested = stubFetch((url) =>
    url === origin ? new Response(null, { status: 502 }) : new Response(tampered),
  )
  await expect(downloadPinnedArchive(pin(GNU_URL))).rejects.toThrow(/SHA-256 mismatch/)
  expect(requested).toEqual([origin, first] as string[])
})

test("an outage of every host names each one, and other hosts have no mirrors", async () => {
  const requested = stubFetch(() => new Response(null, { status: 500 }))
  const failure = await downloadPinnedArchive(pin(GNU_URL)).catch((error: Error) => error.message)
  for (const url of archiveDownloadUrls(GNU_URL)) expect(failure).toContain(`${url}: HTTP 500`)
  expect(requested).toEqual(Array.from(archiveDownloadUrls(GNU_URL)))

  const single = stubFetch(() => new Response(null, { status: 500 }))
  await expect(downloadPinnedArchive(pin(GITHUB_URL))).rejects.toThrow(/HTTP 500/)
  expect(single).toEqual([GITHUB_URL])
})
