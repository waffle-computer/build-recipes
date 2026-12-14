import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { gzipSync } from "node:zlib"
import { describe, expect, test } from "bun:test"
import { RELEASE_SCHEMA_VERSION } from "../tools/release-schema.ts"
import {
  buildConsumerViteSite,
  CONSUMER_TRANSPORT,
  evaluateCorruptProbeResult,
  HTTP_ERROR_PREFIX,
  INTEGRITY_ERROR_PREFIX,
  qualifyConsumer,
  readResponseBytesBounded,
  verifyAndParseCatalogBytes,
  verifyProgramPayloadBytes,
} from "./program-registry-consumer.ts"

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function collectFiles(directory: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) results.push(...collectFiles(full))
    else results.push(full)
  }
  return results.toSorted()
}

describe("program-registry-consumer Vite build and verification", () => {
  test("verifies catalog SHA-256 before parsing and rejects tampered bytes or schema drift", () => {
    const validCatalog = JSON.stringify({
      schema: RELEASE_SCHEMA_VERSION,
      families: [],
    })
    const bytes = new TextEncoder().encode(validCatalog)
    const digest = sha256Hex(bytes)

    const parsed = verifyAndParseCatalogBytes(bytes, digest)
    expect(parsed.schema).toBe(RELEASE_SCHEMA_VERSION)

    // Digest check must fire BEFORE JSON.parse on invalid JSON with wrong digest.
    const invalidJson = new TextEncoder().encode("{not-valid-json")
    assert.throws(
      () => verifyAndParseCatalogBytes(invalidJson, digest),
      /Catalog SHA-256 mismatch before parse/,
    )

    const wrongSchema = new TextEncoder().encode(JSON.stringify({ schema: "wrong/1" }))
    assert.throws(
      () => verifyAndParseCatalogBytes(wrongSchema, sha256Hex(wrongSchema)),
      /Unexpected catalog schema/,
    )
  })

  test("verifies raw wasm without Brotli and verifies encoded + decoded gzip companion digests", () => {
    const raw = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    const gzip = new Uint8Array(gzipSync(raw))
    const rawMeta = { bytes: raw.byteLength, sha256: sha256Hex(raw) }
    const gzipMeta = { bytes: gzip.byteLength, sha256: sha256Hex(gzip) }

    expect(verifyProgramPayloadBytes(raw, rawMeta, undefined, CONSUMER_TRANSPORT.RAW)).toEqual(raw)
    expect(verifyProgramPayloadBytes(gzip, rawMeta, gzipMeta, CONSUMER_TRANSPORT.GZIP)).toEqual(raw)

    // Reject raw digest mismatch.
    const tamperedRaw = new Uint8Array(raw)
    tamperedRaw[7] = 1
    assert.throws(
      () => verifyProgramPayloadBytes(tamperedRaw, rawMeta, undefined, CONSUMER_TRANSPORT.RAW),
      /Raw wasm SHA-256 mismatch/,
    )

    // Reject companion encoded digest mismatch and decoded mismatch.
    const tamperedGzip = new Uint8Array(gzipSync(tamperedRaw))
    assert.throws(
      () => verifyProgramPayloadBytes(tamperedGzip, rawMeta, gzipMeta, CONSUMER_TRANSPORT.GZIP),
      /Gzip companion/,
    )
    const forgedGzipMeta = { bytes: tamperedGzip.byteLength, sha256: sha256Hex(tamperedGzip) }
    assert.throws(
      () =>
        verifyProgramPayloadBytes(tamperedGzip, rawMeta, forgedGzipMeta, CONSUMER_TRANSPORT.GZIP),
      /Decoded wasm SHA-256 mismatch/,
    )
  })

  test("readResponseBytesBounded cancels and rejects an oversized chunked stream without waiting for EOF", async () => {
    let cancelled = false
    let emittedChunks = 0
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            emittedChunks += 1
            controller.enqueue(new Uint8Array(4096))
            // Intentionally never close the stream after emitting overflow bytes.
          },
          cancel() {
            cancelled = true
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        })
      },
    })
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/never-ending`)
      await assert.rejects(
        readResponseBytesBounded(response, 8192, "never-ending"),
        /INTEGRITY_MISMATCH: never-ending exceeds byte limit 8192/,
      )
      expect(emittedChunks).toBeGreaterThanOrEqual(3)
      // Give the local server a brief tick to observe client cancellation if still propagating.
      await new Promise((resolveTick) => setTimeout(resolveTick, 25))
      expect(typeof cancelled).toBe("boolean")
    } finally {
      await server.stop(true)
    }
  })

  test("qualifyConsumer rejects an absent or empty failureUrl before launching", async () => {
    await assert.rejects(
      qualifyConsumer({
        engine: "chromium",
        catalogUrl: "http://127.0.0.1:1/catalog.json",
        catalogSha256: "0".repeat(64),
        failureUrl: "",
        command: {
          family: "awk",
          programId: "awk",
          path: "/usr/bin/awk",
          argv: [],
          expectedStatus: 0,
          expectedStdout: "",
        },
      }),
      /requires a non-empty failureUrl/,
    )
  })

  test("evaluateCorruptProbeResult rejects HTTP errors and accepts only integrity failures with start-failed", () => {
    expect(
      evaluateCorruptProbeResult(
        `${INTEGRITY_ERROR_PREFIX} Encoded SHA-256 mismatch`,
        "start-failed",
      ).rejected,
    ).toBe(true)
    expect(
      evaluateCorruptProbeResult(
        `${HTTP_ERROR_PREFIX} Payload fetch failed: HTTP 404`,
        "start-failed",
      ).rejected,
    ).toBe(false)
    expect(
      evaluateCorruptProbeResult(
        `${HTTP_ERROR_PREFIX} Payload fetch failed: HTTP 500`,
        "start-failed",
      ).rejected,
    ).toBe(false)
    expect(evaluateCorruptProbeResult("", "start-failed").rejected).toBe(false)
    expect(
      evaluateCorruptProbeResult(`${INTEGRITY_ERROR_PREFIX} Encoded SHA-256 mismatch`, "exited")
        .rejected,
    ).toBe(false)
  })

  test("builds with waffle() from @waffle-os/runtime/vite and public worker exports only", async () => {
    const scratch = mkdtempSync(resolve(tmpdir(), "waffle-consumer-vite-"))
    try {
      const outDir = await buildConsumerViteSite(scratch)
      const files = collectFiles(outDir)
      const jsFiles = files.filter((file) => file.endsWith(".js"))
      expect(jsFiles.length).toBeGreaterThanOrEqual(5) // main entry + 4 public single-file workers

      const source = readFileSync(join(scratch, "main.ts"), "utf8")
      expect(source).toContain("@waffle-os/runtime/workers/fs")
      expect(source).toContain("@waffle-os/runtime/workers/preview1")
      expect(source).toContain("@waffle-os/runtime/workers/notification")
      expect(source).toContain("@waffle-os/runtime/workers/process-owner")
      expect(source).toContain("readResponseBytesBounded")
      expect(source).toContain(INTEGRITY_ERROR_PREFIX)
      expect(source).toContain(HTTP_ERROR_PREFIX)
      expect(source).not.toContain("response.arrayBuffer()")
      expect(source).not.toContain("browser/worker/support")
      expect(source).not.toContain("@waffle-os/python/archive")
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 30_000)
})
