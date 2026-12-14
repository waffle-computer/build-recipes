import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import {
  parseFamilyBrowser,
  runFamilyBrowserQualification,
} from "../tools/family-browser-runner.ts"
import { verifyFamilyBundleDirectory } from "../tools/family-bundle.ts"
import { CANONICAL_FAMILIES, type CanonicalFamily } from "../tools/release-schema.ts"
import { readCommittedSdkLock } from "../tools/runtime-bootstrap.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

interface CliArgs {
  readonly engine: ReturnType<typeof parseFamilyBrowser>
  readonly bundlesDir: string
  readonly families: readonly CanonicalFamily[]
  readonly outputPath?: string
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let engineRaw: string | undefined
  let bundlesDir: string | undefined
  let familiesRaw: string | undefined
  let outputPath: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--engine") engineRaw = argv[++i]
    else if (arg === "--bundles-dir") bundlesDir = argv[++i]
    else if (arg === "--families") familiesRaw = argv[++i]
    else if (arg === "--output") outputPath = argv[++i]
    else throw new Error(`Unknown argument: ${arg}`)
  }
  assert.ok(engineRaw, "Missing --engine <chromium|firefox|webkit>")
  assert.ok(bundlesDir, "Missing --bundles-dir <dir>")
  assert.ok(familiesRaw, "Missing --families <comma-separated>")
  const families = familiesRaw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      assert.ok(
        (CANONICAL_FAMILIES as readonly string[]).includes(entry),
        `Unknown canonical family: ${entry}`,
      )
      return entry as CanonicalFamily
    })
  assert.ok(families.length > 0, "At least one family must be selected for browser qualification")
  return {
    engine: parseFamilyBrowser(engineRaw),
    bundlesDir: resolve(bundlesDir),
    families,
    outputPath: outputPath ? resolve(outputPath) : undefined,
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  const lockBytes = readFileSync(join(REPO_ROOT, "waffle-sdk.lock.json"))
  const expectedLockSha256 = createHash("sha256").update(lockBytes).digest("hex")
  const lock = readCommittedSdkLock(REPO_ROOT)

  // Verify every family bundle independently in its own isolated subdirectory (never merged).
  const bundles = args.families.map((family) =>
    verifyFamilyBundleDirectory(join(args.bundlesDir, family), family, {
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
    families: bundles.map((bundle) => ({
      family: bundle.manifest.family,
      manifestSha256: bundle.manifestSha256,
      runId: bundle.manifest.runId,
      runAttempt: bundle.manifest.runAttempt,
    })),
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

await main()
