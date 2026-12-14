import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import {
  parseFamilyBrowser,
  runFamilyBrowserQualification,
} from "../tools/family-browser-runner.ts"
import { verifyFamilyBundleDirectory } from "../tools/family-bundle.ts"
import {
  assertLowerHex40,
  assertNonEmptyString,
  assertPlainObject,
  assertPositiveSafeInt,
  parseStrictJson,
} from "../tools/json-strict.ts"
import { CANONICAL_FAMILIES, type CanonicalFamily } from "../tools/release-schema.ts"
import { readCommittedSdkLock } from "../tools/runtime-bootstrap.ts"
import {
  DOWNLOAD_RECEIPT_FILENAME,
  DOWNLOAD_RECEIPT_SCHEMA,
  type DownloadedFamilyArtifactRecord,
  type FamilyDownloadReceipt,
} from "./download-family-bundles.ts"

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
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let engineRaw: string | undefined
  let bundlesDir: string | undefined
  let familiesRaw: string | undefined
  let outputPath: string | undefined
  let downloadReceiptPath: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--engine") engineRaw = argv[++i]
    else if (arg === "--bundles-dir") bundlesDir = argv[++i]
    else if (arg === "--families") familiesRaw = argv[++i]
    else if (arg === "--output") outputPath = argv[++i]
    else if (arg === "--download-receipt") downloadReceiptPath = argv[++i]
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
  }
}

function readAndVerifyDownloadReceipt(
  receiptPath: string,
  expectedFamilies: readonly CanonicalFamily[],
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
  if (process.env.GITHUB_SHA) assert.equal(sha, process.env.GITHUB_SHA)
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
  const downloadRecords = resolvedReceiptPath
    ? readAndVerifyDownloadReceipt(resolvedReceiptPath, args.families)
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
      ...(process.env.GITHUB_SHA ? { expectedSourceCommit: process.env.GITHUB_SHA } : {}),
    }),
  )
  const result = await runFamilyBrowserQualification({
    engine: args.engine,
    bundles,
  })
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
    workers: result.workers,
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
