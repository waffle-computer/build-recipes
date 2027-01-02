import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, relative, resolve } from "node:path"
import { gzipSync } from "node:zlib"
import { describe, expect, test } from "bun:test"
import { createDeterministicTarGz } from "@waffle-os/runtime/tooling"
import {
  createRecordingBrowser,
  documentResponse,
} from "../tools/browser/recording-page-fixture.ts"
import { describePayloadArchive } from "../tools/payloads/archive.ts"
import {
  BASE_FAMILIES,
  BROWSER_ENGINE,
  FAMILY,
  MEDIA_TYPES,
  PYTHON_STDLIB_PAYLOAD,
  RELEASE_SCHEMA_VERSION,
  SHELL_FAMILIES,
  type ReleasePayload,
} from "../tools/release-schema.ts"
import {
  assertCommandOutcome,
  buildConsumerViteSite,
  CONSUMER_TRANSPORT,
  ENCODED_SHA256_MISMATCH_PREFIX,
  evaluateCorruptProbeResult,
  HTTP_ERROR_PREFIX,
  hydrateCatalogPayloadsForFamily,
  INTEGRITY_ERROR_PREFIX,
  qualifyConsumer,
  readResponseBytesBounded,
  resolveCatalogPayloads,
  runCorruptPayloadProbe,
  runSingleConsumerProbe,
  verifyAndParseCatalogBytes,
  verifyPayloadArchiveBytes,
  verifyProgramPayloadBytes,
} from "./program-registry-consumer.ts"
import {
  ORDINARY_EXIT_KIND,
  PROBE_OUTCOME,
  REFUSAL_REASON,
  refuseExpectation,
  RUN_EXPECTATION,
  RUN_THREW_EXIT_KIND,
} from "./qualification-policy.ts"

/** What Vite makes of the runtime's Workers and of its fork tool. */
const RUNTIME_SITE_FILES = [
  /^assets\/worker-[\w-]+\.js$/,
  /^assets\/disk-worker-[\w-]+\.js$/,
  /^assets\/wafflify-[\w-]+\.wasm$/,
]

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

function createInfiniteChunkResponse(onPull: () => void, onCancel?: () => void): Response {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      onPull()
      controller.enqueue(new Uint8Array(4096))
      // Intentionally never close the stream after emitting overflow bytes.
    },
    cancel() {
      onCancel?.()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "application/octet-stream" },
  })
}

async function runBoundedCancellationCheck(): Promise<void> {
  let streamCancelled = false
  let pulls = 0
  const directResponse = createInfiniteChunkResponse(
    () => {
      pulls += 1
    },
    () => {
      streamCancelled = true
    },
  )
  await assert.rejects(
    readResponseBytesBounded(directResponse, 8192, "direct-stream"),
    /INTEGRITY_MISMATCH: direct-stream exceeds byte limit 8192/,
  )
  expect(pulls).toBe(3)
  expect(streamCancelled).toBe(true)

  let serverChunks = 0
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      return createInfiniteChunkResponse(() => {
        serverChunks += 1
      })
    },
  })
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/never-ending`)
    await assert.rejects(
      readResponseBytesBounded(response, 8192, "never-ending"),
      /INTEGRITY_MISMATCH: never-ending exceeds byte limit 8192/,
    )
    expect(serverChunks).toBeGreaterThanOrEqual(3)
  } finally {
    await server.stop(true)
  }
}

async function runViteConsumerBuildCheck(): Promise<void> {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-consumer-vite-"))
  try {
    const outDir = await buildConsumerViteSite(scratch)
    const files = collectFiles(outDir)
    const jsFiles = files.filter((file) => file.endsWith(".js"))

    const source = readFileSync(join(scratch, "main.ts"), "utf8")
    expect(source).not.toContain("@waffle-os/runtime/workers/")
    expect(source).toContain("program-registry-consumer-client.ts")
    expect(source).not.toContain("response.arrayBuffer()")
    expect(source).not.toContain("browser/worker/support")
    expect(source).not.toContain("@waffle-os/python/archive")

    const bundledJs = jsFiles.map((file) => readFileSync(file, "utf8")).join("\n")
    expect(bundledJs).toContain(ENCODED_SHA256_MISMATCH_PREFIX)
    expect(bundledJs).toContain(HTTP_ERROR_PREFIX)
    // waffle() builds the runtime's Workers and tools into the site, and the page knows their names.
    const siteFiles = files.map((file) => relative(outDir, file))
    for (const built of RUNTIME_SITE_FILES) {
      const name = siteFiles.find((file) => built.test(file))
      assert.ok(name, `The site has no ${built}: ${siteFiles.join(" ")}`)
      expect(bundledJs).toContain(basename(name))
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** All that the browser reader checks in a catalog. */
const MINIMAL_CATALOG = {
  schema: RELEASE_SCHEMA_VERSION,
  baseFamilies: BASE_FAMILIES,
  shellFamilies: SHELL_FAMILIES,
  families: [],
}

function encodeCatalog(catalog: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(catalog))
}

describe("program-registry-consumer Vite build and verification", () => {
  test("verifies catalog SHA-256 before parsing and rejects tampered bytes or schema drift", async () => {
    const bytes = encodeCatalog(MINIMAL_CATALOG)
    const digest = sha256Hex(bytes)

    const parsed = await verifyAndParseCatalogBytes(bytes, digest)
    expect(parsed.schema).toBe(RELEASE_SCHEMA_VERSION)

    // Digest check must fire BEFORE JSON.parse on invalid JSON with wrong digest.
    const invalidJson = new TextEncoder().encode("{not-valid-json")
    await assert.rejects(
      verifyAndParseCatalogBytes(invalidJson, digest),
      /Catalog SHA-256 mismatch before parse/,
    )

    const wrongSchema = encodeCatalog({ ...MINIMAL_CATALOG, schema: "wrong/1" })
    await assert.rejects(
      verifyAndParseCatalogBytes(wrongSchema, sha256Hex(wrongSchema)),
      /Unsupported release catalog version "wrong\/1"/,
    )
  })

  for (const group of ["baseFamilies", "shellFamilies"] as const) {
    test(`refuses a catalog with the right digest and missing or wrong ${group}`, async () => {
      const families = MINIMAL_CATALOG[group]
      const missing = encodeCatalog({ ...MINIMAL_CATALOG, [group]: undefined })
      await assert.rejects(
        verifyAndParseCatalogBytes(missing, sha256Hex(missing)),
        new RegExp(`${group} must be an array`),
      )
      for (const wrong of [[], families.slice(1), families.concat(FAMILY.JQ)]) {
        const bytes = encodeCatalog({ ...MINIMAL_CATALOG, [group]: wrong })
        await assert.rejects(
          verifyAndParseCatalogBytes(bytes, sha256Hex(bytes)),
          new RegExp(`${group} must be exactly`),
        )
      }
    })
  }

  test("verifies raw wasm without Brotli and verifies encoded + decoded gzip companion digests", async () => {
    const raw = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    const gzip = new Uint8Array(gzipSync(raw))
    const rawMeta = { bytes: raw.byteLength, sha256: sha256Hex(raw) }
    const gzipMeta = { bytes: gzip.byteLength, sha256: sha256Hex(gzip) }

    expect(
      await verifyProgramPayloadBytes(raw, rawMeta, undefined, CONSUMER_TRANSPORT.RAW),
    ).toEqual(raw)
    expect(
      await verifyProgramPayloadBytes(gzip, rawMeta, gzipMeta, CONSUMER_TRANSPORT.GZIP),
    ).toEqual(raw)

    // Reject raw digest mismatch with specific encoded SHA-256 mismatch prefix.
    const tamperedRaw = new Uint8Array(raw)
    tamperedRaw[7] = 1
    await assert.rejects(
      verifyProgramPayloadBytes(tamperedRaw, rawMeta, undefined, CONSUMER_TRANSPORT.RAW),
      { message: new RegExp(`^${ENCODED_SHA256_MISMATCH_PREFIX}`) },
    )

    // Flipping the gzip trailer must fail encoded SHA-256 check BEFORE decompression.
    const flippedGzip = new Uint8Array(gzip)
    flippedGzip[flippedGzip.byteLength - 1] =
      (flippedGzip[flippedGzip.byteLength - 1]! ^ 0xff) & 0xff
    await assert.rejects(
      verifyProgramPayloadBytes(flippedGzip, rawMeta, gzipMeta, CONSUMER_TRANSPORT.GZIP),
      { message: new RegExp(`^${ENCODED_SHA256_MISMATCH_PREFIX}`) },
    )

    // Forged encoded metadata pointing to tampered gzip must still fail decoded SHA-256 check.
    const tamperedGzip = new Uint8Array(gzipSync(tamperedRaw))
    const forgedGzipMeta = { bytes: tamperedGzip.byteLength, sha256: sha256Hex(tamperedGzip) }
    await assert.rejects(
      verifyProgramPayloadBytes(tamperedGzip, rawMeta, forgedGzipMeta, CONSUMER_TRANSPORT.GZIP),
      /Decoded SHA-256 mismatch/,
    )
  })

  test(
    "readResponseBytesBounded cancels the underlying stream and rejects oversized chunked responses without EOF",
    runBoundedCancellationCheck,
  )

  test("qualifyConsumer rejects an absent or empty failureUrl or httpErrorUrl before launching", async () => {
    await assert.rejects(
      qualifyConsumer({
        engine: "chromium",
        catalogUrl: "http://127.0.0.1:1/catalog.json",
        catalogSha256: "0".repeat(64),
        failureUrl: "",
        httpErrorUrl: "http://127.0.0.1:1/missing.wasm",
        command: {
          family: "awk",
          programId: "awk",
          path: "/usr/bin/awk",
          argv: [],
          expectedStatus: 0,
          expectedStdout: "",
        },
        expectation: RUN_EXPECTATION,
      }),
      /requires a non-empty failureUrl/,
    )
    await assert.rejects(
      qualifyConsumer({
        engine: "chromium",
        catalogUrl: "http://127.0.0.1:1/catalog.json",
        catalogSha256: "0".repeat(64),
        failureUrl: "http://127.0.0.1:1/corrupt.wasm",
        httpErrorUrl: "",
        command: {
          family: "awk",
          programId: "awk",
          path: "/usr/bin/awk",
          argv: [],
          expectedStatus: 0,
          expectedStdout: "",
        },
        expectation: RUN_EXPECTATION,
      }),
      /requires a non-empty httpErrorUrl/,
    )
  })

  test("a consumer page that fails to load is reported without waiting for qualification", async () => {
    const origin = "http://127.0.0.1:4100"
    const { browser, steps } = createRecordingBrowser(async (target) =>
      documentResponse(404, target),
    )
    await expect(
      runSingleConsumerProbe(browser, origin, BROWSER_ENGINE.WEBKIT, {
        catalogUrl: `${origin}/catalog.json`,
        catalogSha256: "0".repeat(64),
        failureUrl: `${origin}/corrupt.wasm`,
        httpErrorUrl: `${origin}/missing.wasm`,
        command: {
          family: "awk",
          programId: "awk",
          path: "/usr/bin/awk",
          argv: [],
          expectedStatus: 0,
        },
        expectation: RUN_EXPECTATION,
      }),
    ).rejects.toThrow(`Page failed to load: HTTP 404 ${origin}/?catalog=`)
    expect(steps).toEqual(["route", "goto 30000", "unroute", "close"])
  })

  const outcomeSpec = {
    family: "python",
    programId: "python",
    path: "/usr/bin/python",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdout: "Python 3.15.2\n",
  }
  const glFloorRefusal = {
    outcome: PROBE_OUTCOME.REFUSE,
    reason: REFUSAL_REASON.GL_FLOOR,
    status: 3,
    stderrContains: "GL 4.3 required",
  } as const
  const ordinaryExit = {
    exitKind: ORDINARY_EXIT_KIND,
    stdout: "",
    stopRequested: null,
    startFailure: "",
  }

  test("assertCommandOutcome accepts honest refusals and rejects hangs, successes, and silent failures", () => {
    expect(() =>
      assertCommandOutcome(
        { ...ordinaryExit, status: 3, stderr: "wink: GL 4.3 required, adapter offers 3.2\n" },
        outcomeSpec,
        glFloorRefusal,
      ),
    ).not.toThrow()
    expect(() =>
      assertCommandOutcome(
        { ...ordinaryExit, status: 0, stderr: "GL 4.3 required" },
        outcomeSpec,
        glFloorRefusal,
      ),
    ).toThrow(/exited 0, expected 3/)
    expect(() =>
      assertCommandOutcome(
        { ...ordinaryExit, status: 3, stderr: "segfault" },
        outcomeSpec,
        glFloorRefusal,
      ),
    ).toThrow(/did not report "GL 4.3 required"/)
    expect(() =>
      assertCommandOutcome(
        { ...ordinaryExit, status: -1, stderr: "GL 4.3 required", stopRequested: "deadline" },
        outcomeSpec,
        glFloorRefusal,
      ),
    ).toThrow(/hang cap/)
    expect(() =>
      assertCommandOutcome(
        { ...ordinaryExit, status: 0, stdout: "Python 3.15.2\n", stderr: "" },
        outcomeSpec,
        RUN_EXPECTATION,
      ),
    ).not.toThrow()
    expect(() =>
      assertCommandOutcome(
        { ...ordinaryExit, status: 1, stderr: "GL 4.3 required" },
        outcomeSpec,
        RUN_EXPECTATION,
      ),
    ).toThrow(/Unexpected command status/)
  })

  test("assertCommandOutcome never counts crashes, runtime errors, other statuses or empty markers as refusals", () => {
    const crashes = [
      { ...ordinaryExit, exitKind: "signaled", status: -1, stderr: "GL 4.3 required\n" },
      {
        ...ordinaryExit,
        exitKind: "start-failed",
        status: -1,
        stderr: "",
        startFailure: '{"message":"GL 4.3 required"}',
      },
      {
        ...ordinaryExit,
        exitKind: RUN_THREW_EXIT_KIND,
        status: -1,
        stderr: "",
        startFailure: "GL 4.3 required",
      },
    ]
    for (const command of crashes) {
      expect(() => assertCommandOutcome(command, outcomeSpec, glFloorRefusal)).toThrow(
        new RegExp(`did not exit normally \\(${command.exitKind}\\)`),
      )
    }
    expect(() =>
      assertCommandOutcome(
        { ...ordinaryExit, status: 1, stderr: "GL 4.3 required\n" },
        outcomeSpec,
        glFloorRefusal,
      ),
    ).toThrow(/exited 1, expected 3/)
    expect(() =>
      assertCommandOutcome({ ...ordinaryExit, status: 3, stderr: "anything\n" }, outcomeSpec, {
        ...glFloorRefusal,
        stderrContains: "",
      }),
    ).toThrow(/non-empty stderr marker/)
    expect(() =>
      assertCommandOutcome({ ...ordinaryExit, status: 0, stderr: "" }, outcomeSpec, {
        ...glFloorRefusal,
        status: 0,
      }),
    ).toThrow(/positive exit code/)
    expect(() => refuseExpectation(REFUSAL_REASON.MEMORY_ADMISSION, 2, "  ")).toThrow(
      /non-empty stderr marker/,
    )
  })

  test("evaluateCorruptProbeResult requires encoded SHA-256 mismatch and rejects generic or HTTP errors", () => {
    expect(
      evaluateCorruptProbeResult(`${ENCODED_SHA256_MISMATCH_PREFIX} dead != beef`, "start-failed")
        .rejected,
    ).toBe(true)
    // Generic decompression failure must NOT satisfy the encoded SHA-256 check on same-length fixtures.
    expect(
      evaluateCorruptProbeResult(
        `${INTEGRITY_ERROR_PREFIX} Gzip decompression failed: bad crc`,
        "start-failed",
      ).rejected,
    ).toBe(false)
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
      evaluateCorruptProbeResult(`${ENCODED_SHA256_MISMATCH_PREFIX} dead != beef`, "exited")
        .rejected,
    ).toBe(false)
  })

  test("runCorruptPayloadProbe requires start-failed and propagates unexpected runtime exceptions", async () => {
    const passing = await runCorruptPayloadProbe(
      { run: async () => ({ exit: { kind: "start-failed" } }) },
      "/usr/bin/waffle-corrupt-check",
      () => `${ENCODED_SHA256_MISMATCH_PREFIX} dead != beef`,
    )
    expect(passing.rejected).toBe(true)

    const httpFailure = await runCorruptPayloadProbe(
      { run: async () => ({ exit: { kind: "start-failed" } }) },
      "/usr/bin/waffle-http-error-check",
      () => `${HTTP_ERROR_PREFIX} Payload fetch failed: HTTP 404`,
    )
    expect(httpFailure.rejected).toBe(false)

    // Even when the loader recorded an integrity mismatch, an unexpected runtime exception must propagate.
    await assert.rejects(
      runCorruptPayloadProbe(
        {
          run: async () => {
            throw new Error("unexpected worker crash")
          },
        },
        "/usr/bin/waffle-corrupt-check",
        () => `${ENCODED_SHA256_MISMATCH_PREFIX} dead != beef`,
      ),
      /unexpected worker crash/,
    )
  })

  test(
    "builds with waffle() from @waffle-os/runtime/vite and bundles the shared consumer client",
    runViteConsumerBuildCheck,
    30_000,
  )

  test("resolves, verifies, and hydrates own non-root payloads and cross-family requires", async () => {
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    const resourcesTarGz = createDeterministicTarGz([
      {
        path: "datafiles/colormanagement/config.ocio",
        bytes: encoder.encode("ocio: 2\n"),
        mode: 0o644,
      },
      { path: "scripts/startup/bl_ui.py", bytes: encoder.encode("# ui\n"), mode: 0o644 },
    ])
    const stdlibTarGz = createDeterministicTarGz([
      {
        path: "usr/local/lib/python3.15/os.py",
        bytes: encoder.encode("# stdlib os\n"),
        mode: 0o644,
      },
    ])
    const resourcesDesc = describePayloadArchive(resourcesTarGz, "jq-resources.tgz").descriptor
    const stdlibDesc = describePayloadArchive(stdlibTarGz, "python-stdlib.tgz").descriptor
    const resourcesPayload: ReleasePayload = {
      name: "resources",
      filename: "jq-resources.tgz",
      mountPath: "/usr/share/blender/5.2",
      descriptor: resourcesDesc,
    }
    const stdlibPayload: ReleasePayload = {
      name: PYTHON_STDLIB_PAYLOAD,
      filename: "python-stdlib.tgz",
      mountPath: "/",
      descriptor: stdlibDesc,
    }
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const { pathname } = new URL(request.url)
        if (pathname === "/assets/jq-resources.tgz") {
          return new Response(new Uint8Array(resourcesTarGz), {
            headers: { "Content-Type": MEDIA_TYPES.gzip },
          })
        }
        if (pathname === "/assets/python-stdlib.tgz") {
          return new Response(new Uint8Array(stdlibTarGz), {
            headers: { "Content-Type": MEDIA_TYPES.gzip },
          })
        }
        return new Response("Not Found", { status: 404 })
      },
    })
    try {
      const catalog = {
        assetBase: `http://127.0.0.1:${server.port}/assets/`,
        families: [
          {
            name: FAMILY.PYTHON,
            artifacts: [
              {
                filename: stdlibPayload.filename,
                path: `assets/${stdlibPayload.filename}`,
                bytes: stdlibDesc.compressedBytes,
                sha256: stdlibDesc.compressedSha256,
                mediaType: MEDIA_TYPES.gzip,
              },
            ],
            payloads: [stdlibPayload],
            requires: [],
          },
          {
            name: FAMILY.JQ,
            artifacts: [
              {
                filename: resourcesPayload.filename,
                path: `dist/${resourcesPayload.filename}`,
                bytes: resourcesDesc.compressedBytes,
                sha256: resourcesDesc.compressedSha256,
                mediaType: MEDIA_TYPES.gzip,
              },
            ],
            payloads: [resourcesPayload],
            requires: [{ family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD }],
          },
        ],
      } as unknown as Parameters<typeof hydrateCatalogPayloadsForFamily>[1]

      const resolved = resolveCatalogPayloads(catalog, FAMILY.JQ)
      expect(resolved.map((entry) => `${entry.ownerFamily}/${entry.payload.name}`)).toEqual([
        "jq/resources",
        "python/stdlib",
      ])

      // Verify pre-decompression encoded SHA-256 check on payload archives.
      const tampered = new Uint8Array(resourcesTarGz)
      tampered[tampered.byteLength - 1] = (tampered[tampered.byteLength - 1]! ^ 0xff) & 0xff
      await assert.rejects(
        verifyPayloadArchiveBytes(tampered, resourcesPayload, resolved[0]!.artifact),
        { message: new RegExp(`^${ENCODED_SHA256_MISMATCH_PREFIX}`) },
      )

      const fetchedUrls: string[] = []
      const mountedFiles = new Map<string, Uint8Array>()
      const written = await hydrateCatalogPayloadsForFamily(
        {
          mkdirp: async () => {},
          writeFile: async (path, bytes) => {
            mountedFiles.set(path, bytes)
          },
        },
        catalog,
        FAMILY.JQ,
        fetchedUrls,
      )
      expect(fetchedUrls.toSorted()).toEqual([
        `http://127.0.0.1:${server.port}/assets/jq-resources.tgz`,
        `http://127.0.0.1:${server.port}/assets/python-stdlib.tgz`,
      ])
      expect(written.toSorted()).toEqual([
        "/usr/local/lib/python3.15/os.py",
        "/usr/share/blender/5.2/datafiles/colormanagement/config.ocio",
        "/usr/share/blender/5.2/scripts/startup/bl_ui.py",
      ])
      expect(decoder.decode(mountedFiles.get("/usr/local/lib/python3.15/os.py"))).toBe(
        "# stdlib os\n",
      )
      expect(
        decoder.decode(
          mountedFiles.get("/usr/share/blender/5.2/datafiles/colormanagement/config.ocio"),
        ),
      ).toBe("ocio: 2\n")

      // Missing required family fails closed.
      const missingProvider = {
        ...catalog,
        families: catalog.families.filter((entry) => entry.name !== FAMILY.PYTHON),
      }
      expect(() => resolveCatalogPayloads(missingProvider, FAMILY.JQ)).toThrow(
        /family "python" is missing from catalog/,
      )
    } finally {
      await server.stop(true)
    }
  })
})
