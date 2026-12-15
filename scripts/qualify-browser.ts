import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import {
  parseFamilyBrowser,
  runFamilyBrowserQualification,
  type FamilyBrowser,
} from "../tools/family-browser-runner.ts"
import { assertBrowserHelperFetches } from "../tools/family-spec.ts"
import { verifyFamilyBundleDirectory, type VerifiedFamilyBundle } from "../tools/family-bundle.ts"
import {
  assertLowerHex40,
  assertNonEmptyString,
  assertPlainObject,
  assertPositiveSafeInt,
  parseStrictJson,
} from "../tools/json-strict.ts"
import {
  CANONICAL_FAMILIES,
  FAMILY,
  RELEASE_SCHEMA_VERSION,
  type CanonicalFamily,
} from "../tools/release-schema.ts"
import { readCommittedSdkLock } from "../tools/runtime-bootstrap.ts"
import type { WaffleSdkLock } from "../tools/sdk-lock.ts"
import {
  DOWNLOAD_RECEIPT_FILENAME,
  DOWNLOAD_RECEIPT_SCHEMA,
  type DownloadedFamilyArtifactRecord,
  type FamilyDownloadReceipt,
} from "./download-family-bundles.ts"
import {
  CONSUMER_TRANSPORT,
  qualifyConsumer,
  type ConsumerCommandSpec,
  type ConsumerQualificationResult,
} from "./program-registry-consumer.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/
const RECEIPT_KEYS = ["schema", "repo", "runId", "runAttempt", "sha", "artifacts"] as const
const ARTIFACT_KEYS = ["family", "artifactId", "artifactName", "zipDigest", "zipBytes"] as const

interface CliArgs {
  readonly engine: ReturnType<typeof parseFamilyBrowser>
  readonly bundlesDir: string
  readonly families: readonly CanonicalFamily[]
  readonly outputPath?: string
  readonly downloadReceiptPath?: string
  readonly sourceCommit?: string
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let engineRaw: string | undefined
  let bundlesDir: string | undefined
  let familiesRaw: string | undefined
  let outputPath: string | undefined
  let downloadReceiptPath: string | undefined
  let sourceCommit: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--engine") engineRaw = argv[++i]
    else if (arg === "--bundles-dir") bundlesDir = argv[++i]
    else if (arg === "--families") familiesRaw = argv[++i]
    else if (arg === "--output") outputPath = argv[++i]
    else if (arg === "--download-receipt") downloadReceiptPath = argv[++i]
    else if (arg === "--source-commit") sourceCommit = argv[++i]
    else throw new Error(`Unknown argument: ${arg}`)
  }
  assert.ok(engineRaw, "Missing --engine <chromium|firefox|webkit>")
  assert.ok(bundlesDir, "Missing --bundles-dir <dir>")
  assert.ok(familiesRaw, "Missing --families <comma-separated>")
  const seen = new Set<string>()
  const families = familiesRaw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      assert.ok(
        (CANONICAL_FAMILIES as readonly string[]).includes(entry),
        `Unknown canonical family: ${entry}`,
      )
      assert.ok(!seen.has(entry), `Duplicate family in --families: ${entry}`)
      seen.add(entry)
      return entry as CanonicalFamily
    })
  assert.ok(families.length > 0, "At least one family must be selected for browser qualification")
  return {
    engine: parseFamilyBrowser(engineRaw),
    bundlesDir: resolve(bundlesDir),
    families,
    outputPath: outputPath ? resolve(outputPath) : undefined,
    downloadReceiptPath: downloadReceiptPath ? resolve(downloadReceiptPath) : undefined,
    sourceCommit: sourceCommit ? assertLowerHex40(sourceCommit, "--source-commit") : undefined,
  }
}

function readAndVerifyDownloadReceipt(
  receiptPath: string,
  expectedFamilies: readonly CanonicalFamily[],
  expectedSourceCommit?: string,
): ReadonlyMap<CanonicalFamily, DownloadedFamilyArtifactRecord> {
  const parsed = assertPlainObject(
    parseStrictJson(readFileSync(receiptPath, "utf8")),
    "download receipt",
    RECEIPT_KEYS,
  )
  assert.equal(parsed.schema, DOWNLOAD_RECEIPT_SCHEMA, "Unexpected download receipt schema")
  assertNonEmptyString(parsed.repo, "downloadReceipt.repo")
  const runId = assertNonEmptyString(parsed.runId, "downloadReceipt.runId")
  const runAttempt = assertNonEmptyString(parsed.runAttempt, "downloadReceipt.runAttempt")
  const sha = assertLowerHex40(parsed.sha, "downloadReceipt.sha")
  if (process.env.GITHUB_RUN_ID) assert.equal(runId, process.env.GITHUB_RUN_ID)
  if (process.env.GITHUB_RUN_ATTEMPT) assert.equal(runAttempt, process.env.GITHUB_RUN_ATTEMPT)
  if (expectedSourceCommit) assert.equal(sha, expectedSourceCommit)
  assert.ok(Array.isArray(parsed.artifacts), "downloadReceipt.artifacts must be an array")
  const byFamily = new Map<CanonicalFamily, DownloadedFamilyArtifactRecord>()
  const receiptFamilies: string[] = []
  for (const [index, raw] of parsed.artifacts.entries()) {
    const obj = assertPlainObject(raw, `downloadReceipt.artifacts[${index}]`, ARTIFACT_KEYS)
    const family = assertNonEmptyString(obj.family, `downloadReceipt.artifacts[${index}].family`)
    assert.ok(
      (CANONICAL_FAMILIES as readonly string[]).includes(family),
      `Unknown family in download receipt: ${family}`,
    )
    const artifactId = assertPositiveSafeInt(
      obj.artifactId,
      `downloadReceipt.artifacts[${index}].artifactId`,
    )
    const artifactName = assertNonEmptyString(
      obj.artifactName,
      `downloadReceipt.artifacts[${index}].artifactName`,
    )
    const zipDigest = assertNonEmptyString(
      obj.zipDigest,
      `downloadReceipt.artifacts[${index}].zipDigest`,
    )
    assert.ok(SHA256_DIGEST_PATTERN.test(zipDigest), `Invalid zipDigest: ${zipDigest}`)
    const zipBytes = assertPositiveSafeInt(
      obj.zipBytes,
      `downloadReceipt.artifacts[${index}].zipBytes`,
    )
    const typedFamily = family as CanonicalFamily
    assert.ok(!byFamily.has(typedFamily), `Duplicate family in download receipt: ${family}`)
    receiptFamilies.push(typedFamily)
    byFamily.set(typedFamily, {
      family: typedFamily,
      artifactId,
      artifactName,
      zipDigest,
      zipBytes,
    })
  }
  assert.deepEqual(
    receiptFamilies,
    Array.from(expectedFamilies),
    "Download receipt families order/membership differs from --families",
  )
  return byFamily as ReadonlyMap<CanonicalFamily, DownloadedFamilyArtifactRecord>
}

const CONSUMER_PROBE_BY_FAMILY: Readonly<Record<CanonicalFamily, ConsumerCommandSpec>> = {
  [FAMILY.AWK]: {
    family: FAMILY.AWK,
    programId: "awk",
    path: "/usr/bin/awk",
    argv: ['BEGIN { print "consumer-ok" }'],
    expectedStatus: 0,
    expectedStdout: "consumer-ok\n",
  },
  [FAMILY.COREUTILS]: {
    family: FAMILY.COREUTILS,
    programId: "echo",
    path: "/usr/bin/echo",
    argv: ["consumer-ok"],
    expectedStatus: 0,
    expectedStdout: "consumer-ok\n",
  },
  [FAMILY.DIFFUTILS]: {
    family: FAMILY.DIFFUTILS,
    programId: "diff",
    path: "/usr/bin/diff",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "diff",
  },
  [FAMILY.FINDUTILS]: {
    family: FAMILY.FINDUTILS,
    programId: "find",
    path: "/usr/bin/find",
    argv: ["/", "-maxdepth", "0"],
    expectedStatus: 0,
    expectedStdout: "/\n",
  },
  [FAMILY.GIT_WASI]: {
    family: FAMILY.GIT_WASI,
    programId: "git",
    path: "/usr/bin/git",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "git version",
  },
  [FAMILY.GREP]: {
    family: FAMILY.GREP,
    programId: "grep",
    path: "/usr/bin/grep",
    argv: ["-V"],
    expectedStatus: 0,
    expectedStdoutContains: "grep",
  },
  [FAMILY.JQ]: {
    family: FAMILY.JQ,
    programId: "jq",
    path: "/usr/bin/jq",
    argv: ["-n", '"consumer-ok"'],
    expectedStatus: 0,
    expectedStdout: '"consumer-ok"\n',
  },
  [FAMILY.PYTHON]: {
    family: FAMILY.PYTHON,
    programId: "python",
    path: "/usr/bin/python",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdout: "Python 3.15.2\n",
  },
  [FAMILY.RIPGREP]: {
    family: FAMILY.RIPGREP,
    programId: "rg",
    path: "/usr/bin/rg",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "ripgrep",
  },
  [FAMILY.SED]: {
    family: FAMILY.SED,
    programId: "sed",
    path: "/usr/bin/sed",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "sed",
  },
  [FAMILY.TAR]: {
    family: FAMILY.TAR,
    programId: "tar",
    path: "/usr/bin/tar",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "bsdtar",
  },
}

const DETERMINISTIC_CONSUMER_FAMILIES: readonly CanonicalFamily[] = [
  FAMILY.AWK,
  FAMILY.COREUTILS,
  FAMILY.JQ,
  FAMILY.FINDUTILS,
  FAMILY.PYTHON,
]

function selectConsumerBundle(bundles: readonly VerifiedFamilyBundle[]): {
  readonly bundle: VerifiedFamilyBundle
  readonly command: ConsumerCommandSpec
} {
  for (const preferred of DETERMINISTIC_CONSUMER_FAMILIES) {
    const found = bundles.find((entry) => entry.manifest.family === preferred)
    if (found) return { bundle: found, command: CONSUMER_PROBE_BY_FAMILY[preferred] }
  }
  const fallback = bundles[0]
  assert.ok(fallback, "At least one verified bundle is required for consumer qualification")
  return { bundle: fallback, command: CONSUMER_PROBE_BY_FAMILY[fallback.manifest.family] }
}

function flipLastByte(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  assert.ok(bytes.byteLength > 0, "Cannot corrupt an empty payload")
  const mutated = new Uint8Array(bytes.byteLength)
  mutated.set(bytes)
  mutated[mutated.byteLength - 1] = (mutated[mutated.byteLength - 1]! ^ 0xff) & 0xff
  return mutated
}

async function runViteConsumerQualification(
  engine: FamilyBrowser,
  bundles: readonly VerifiedFamilyBundle[],
  lock: WaffleSdkLock,
): Promise<{
  readonly raw: ConsumerQualificationResult
  readonly gzip: ConsumerQualificationResult
}> {
  const { bundle, command } = selectConsumerBundle(bundles)
  const program = bundle.manifest.programs.find((entry) => entry.id === command.programId)
  assert.ok(program, `Bundle ${bundle.manifest.family} missing program ${command.programId}`)
  const wasmBytes = readFileSync(join(bundle.publicDir, program.wasm))
  const gzipBytes = readFileSync(join(bundle.publicDir, program.gzip))
  const corruptRawBytes = flipLastByte(wasmBytes)
  const corruptGzipBytes = flipLastByte(gzipBytes)
  const wasmSha = createHash("sha256").update(wasmBytes).digest("hex")
  const gzipSha = createHash("sha256").update(gzipBytes).digest("hex")
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
  }

  let catalogBytes = Buffer.alloc(0)
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/catalog.json") {
        return new Response(catalogBytes, {
          headers: { ...cors, "Content-Type": "application/json" },
        })
      }
      if (pathname === `/assets/${program.wasm}`) {
        return new Response(wasmBytes, { headers: { ...cors, "Content-Type": "application/wasm" } })
      }
      if (pathname === `/assets/${program.gzip}`) {
        return new Response(gzipBytes, { headers: { ...cors, "Content-Type": "application/gzip" } })
      }
      if (pathname === "/assets/corrupt-raw.wasm") {
        return new Response(corruptRawBytes, {
          headers: { ...cors, "Content-Type": "application/wasm" },
        })
      }
      if (pathname === "/assets/corrupt-gzip.wasm.gz") {
        return new Response(corruptGzipBytes, {
          headers: { ...cors, "Content-Type": "application/gzip" },
        })
      }
      return new Response("Not Found", { status: 404, headers: cors })
    },
  })

  try {
    const origin = `http://127.0.0.1:${server.port}`
    const catalog = {
      schema: RELEASE_SCHEMA_VERSION,
      tag: "programs-v0.0.0-qualify",
      publishedAt: new Date().toISOString(),
      sourceCommit: bundle.manifest.sourceCommit,
      assetBase: `${origin}/assets/`,
      runtime: {
        package: "@waffle-os/runtime",
        version: lock.runtime.version,
        commit: lock.runtime.kernelCommit,
        hostInterface: lock.runtime.waffleHostInterface,
      },
      families: [
        {
          name: bundle.manifest.family,
          programs: [
            {
              id: program.id,
              path: program.path,
              aliases: program.aliases,
              ...(program.argv0 ? { argv0: program.argv0 } : {}),
              wasm: program.wasm,
              gzip: program.gzip,
              prepared: program.prepared,
            },
          ],
          artifacts: [
            {
              filename: program.wasm,
              sha256: wasmSha,
              bytes: wasmBytes.byteLength,
              mediaType: "application/wasm",
            },
            {
              filename: program.gzip,
              sha256: gzipSha,
              bytes: gzipBytes.byteLength,
              mediaType: "application/gzip",
            },
          ],
        },
      ],
    }
    catalogBytes = Buffer.from(JSON.stringify(catalog))
    const catalogSha256 = createHash("sha256").update(catalogBytes).digest("hex")
    const raw = await qualifyConsumer({
      engine,
      catalogUrl: `${origin}/catalog.json`,
      catalogSha256,
      transport: CONSUMER_TRANSPORT.RAW,
      command,
      failureUrl: `${origin}/assets/corrupt-raw.wasm`,
      httpErrorUrl: `${origin}/assets/http-error-404.wasm`,
    })
    const gzip = await qualifyConsumer({
      engine,
      catalogUrl: `${origin}/catalog.json`,
      catalogSha256,
      transport: CONSUMER_TRANSPORT.GZIP,
      command,
      failureUrl: `${origin}/assets/corrupt-gzip.wasm.gz`,
      httpErrorUrl: `${origin}/assets/http-error-404.wasm.gz`,
    })
    return { raw, gzip }
  } finally {
    await server.stop(true)
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  const lockBytes = readFileSync(join(REPO_ROOT, "waffle-sdk.lock.json"))
  const expectedLockSha256 = createHash("sha256").update(lockBytes).digest("hex")
  const lock = readCommittedSdkLock(REPO_ROOT)

  const defaultReceiptPath = join(args.bundlesDir, DOWNLOAD_RECEIPT_FILENAME)
  const resolvedReceiptPath =
    args.downloadReceiptPath ?? (existsSync(defaultReceiptPath) ? defaultReceiptPath : undefined)
  if (process.env.GITHUB_ACTIONS === "true") {
    assert.ok(
      resolvedReceiptPath && existsSync(resolvedReceiptPath),
      "Download receipt with verified GitHub artifact IDs and digests is required under GITHUB_ACTIONS=true",
    )
  }
  const expectedSourceCommit =
    args.sourceCommit ?? process.env.WAFFLE_PROOF_COMMIT ?? process.env.GITHUB_SHA
  const downloadRecords = resolvedReceiptPath
    ? readAndVerifyDownloadReceipt(resolvedReceiptPath, args.families, expectedSourceCommit)
    : undefined

  // Verify every family bundle independently in its own isolated subdirectory (never merged).
  const bundles = args.families.map((family) =>
    verifyFamilyBundleDirectory(join(args.bundlesDir, family), family, {
      repoRoot: REPO_ROOT,
      expectedSdkLockSha256: expectedLockSha256,
      expectedWaffleHostInterface: lock.runtime.waffleHostInterface,
      ...(process.env.GITHUB_RUN_ID ? { expectedRunId: process.env.GITHUB_RUN_ID } : {}),
      ...(process.env.GITHUB_RUN_ATTEMPT
        ? { expectedRunAttempt: process.env.GITHUB_RUN_ATTEMPT }
        : {}),
      ...(expectedSourceCommit ? { expectedSourceCommit } : {}),
    }),
  )
  const result = await runFamilyBrowserQualification({
    engine: args.engine,
    bundles,
  })
  assertBrowserHelperFetches(args.families, result.pageResult.observedAssetFetches)
  const consumerQualification = await runViteConsumerQualification(args.engine, bundles, lock)
  const receipt = {
    schema: "waffle-browser-qualification/1",
    engine: result.engine,
    version: result.version,
    playwright: result.playwright,
    browserBuild: result.browserBuild,
    platform: result.platform,
    arch: result.arch,
    bun: result.bun,
    sdkLockSha256: expectedLockSha256,
    artifactIds: downloadRecords
      ? bundles.map((bundle) => downloadRecords.get(bundle.manifest.family)!.artifactId)
      : undefined,
    families: bundles.map((bundle) => {
      const download = downloadRecords?.get(bundle.manifest.family)
      return {
        family: bundle.manifest.family,
        manifestSha256: bundle.manifestSha256,
        runId: bundle.manifest.runId,
        runAttempt: bundle.manifest.runAttempt,
        ...(download
          ? {
              artifactId: download.artifactId,
              artifactName: download.artifactName,
              artifactZipDigest: download.zipDigest,
            }
          : {}),
      }
    }),
    completedCases: result.pageResult.completed,
    fetchedPrograms: result.pageResult.fetchedPrograms,
    observedAssetFetches: result.pageResult.observedAssetFetches,
    workers: result.workers,
    consumerQualification: {
      raw: {
        transport: consumerQualification.raw.transport,
        fetchedUrls: consumerQualification.raw.fetchedUrls,
        failureRejected: consumerQualification.raw.failureRejected,
        failureMessage: consumerQualification.raw.failureMessage,
        httpErrorRejectedAsIntegrity: consumerQualification.raw.httpErrorRejectedAsIntegrity,
        httpErrorMessage: consumerQualification.raw.httpErrorMessage,
        disposed: consumerQualification.raw.disposed,
      },
      gzip: {
        transport: consumerQualification.gzip.transport,
        fetchedUrls: consumerQualification.gzip.fetchedUrls,
        failureRejected: consumerQualification.gzip.failureRejected,
        failureMessage: consumerQualification.gzip.failureMessage,
        httpErrorRejectedAsIntegrity: consumerQualification.gzip.httpErrorRejectedAsIntegrity,
        httpErrorMessage: consumerQualification.gzip.httpErrorMessage,
        disposed: consumerQualification.gzip.disposed,
      },
    },
  }
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`
  if (args.outputPath) {
    mkdirSync(dirname(args.outputPath), { recursive: true })
    writeFileSync(args.outputPath, serialized)
  }
  process.stdout.write(serialized)
}

export type { FamilyDownloadReceipt }

await main()
