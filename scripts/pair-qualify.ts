import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  verifyEchoPairEvidence,
  writeEchoPairEvidence,
  type EchoPairEvidenceReceipt,
} from "../packages/coreutils/scripts/echo-artifact.ts"
import {
  proofIdentity,
  verifyXargsArtifact,
  writeXargsArtifact,
  type XargsArtifactReceipt,
} from "../packages/findutils/scripts/xargs-artifact.ts"
import { verifyFamilyBundleDirectory, type VerifiedFamilyBundle } from "../tools/family-bundle.ts"
import { parseStrictJson } from "../tools/json-strict.ts"
import { readCommittedSdkLock } from "../tools/runtime-bootstrap.ts"
import { PAIR_PEERS, type MissingPairPeer } from "./ci-plan.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

export const PAIR_QUALIFICATION_SCHEMA = "waffle-pair-qualification/1" as const

export interface PairQualifyCliArgs {
  readonly bundlesDir: string
  readonly downloadReceiptPath?: string
  readonly missingPeer: MissingPairPeer
  readonly outputPath?: string
}

export interface PairQualificationReceipt {
  readonly schema: typeof PAIR_QUALIFICATION_SCHEMA
  readonly sourceCommit: string
  readonly runId: string | null
  readonly runAttempt: string | null
  readonly missingPeer: MissingPairPeer
  readonly sdkLockSha256: string
  readonly coreutilsBundleManifestSha256: string | null
  readonly findutilsBundleManifestSha256: string | null
  readonly echoGuestSha256: string
  readonly xargsGuestSha256: string
  readonly passed: true
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function parsePairQualifyArgs(argv: readonly string[]): PairQualifyCliArgs {
  let bundlesDir: string | undefined
  let downloadReceiptPath: string | undefined
  let missingPeer: MissingPairPeer = PAIR_PEERS.none
  let outputPath: string | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--bundles-dir") {
      bundlesDir = argv[++i]
      assert.ok(bundlesDir, "Missing value for --bundles-dir")
    } else if (arg === "--download-receipt") {
      downloadReceiptPath = argv[++i]
      assert.ok(downloadReceiptPath, "Missing value for --download-receipt")
    } else if (arg === "--missing-peer") {
      const value = argv[++i]
      assert.ok(
        value === PAIR_PEERS.none ||
          value === PAIR_PEERS.coreutils ||
          value === PAIR_PEERS.findutils,
        `Invalid --missing-peer value: ${String(value)}`,
      )
      missingPeer = value
    } else if (arg === "--output") {
      outputPath = argv[++i]
      assert.ok(outputPath, "Missing value for --output")
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  assert.ok(bundlesDir, "Missing --bundles-dir")
  return {
    bundlesDir: resolve(bundlesDir),
    downloadReceiptPath: downloadReceiptPath ? resolve(downloadReceiptPath) : undefined,
    missingPeer,
    outputPath: outputPath ? resolve(outputPath) : undefined,
  }
}

function stripGithubTokens(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env }
  delete cleaned.GITHUB_TOKEN
  delete cleaned.GH_TOKEN
  return cleaned
}

function verifyDownloadReceiptBindings(
  receiptPath: string,
  expectedFamilies: readonly ("coreutils" | "findutils")[],
  sourceCommit: string,
): void {
  const raw = parseStrictJson(readFileSync(receiptPath, "utf8")) as {
    readonly sha?: unknown
    readonly artifacts?: readonly { readonly family?: unknown }[]
  }
  assert.equal(raw.sha, sourceCommit, "Download receipt sha does not match checked-out commit")
  assert.ok(Array.isArray(raw.artifacts), "Download receipt missing artifacts array")
  const downloaded = new Set(raw.artifacts.map((entry) => entry.family))
  for (const family of expectedFamilies) {
    assert.ok(downloaded.has(family), `Download receipt missing expected bundle for ${family}`)
  }
}

export interface RunPairQualificationOptions {
  readonly repoRoot?: string
  readonly bundlesDir: string
  readonly downloadReceiptPath?: string
  readonly missingPeer: MissingPairPeer
  readonly outputPath?: string
  readonly allowLocalIdentity?: boolean
  readonly runCommand?: (
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ) => void
}

function defaultRunCommand(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): void {
  execFileSync(command, Array.from(args), {
    cwd: options.cwd,
    env: options.env,
    stdio: "inherit",
    maxBuffer: 32 * 1024 * 1024,
  })
}

export function runPairQualification(
  options: RunPairQualificationOptions,
): PairQualificationReceipt {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT)
  const runCmd = options.runCommand ?? defaultRunCommand
  const cleanEnv = stripGithubTokens(process.env)
  const lockBytes = readFileSync(join(repoRoot, "waffle-sdk.lock.json"))
  const sdkLockSha256 = sha256Hex(lockBytes)
  const lock = readCommittedSdkLock(repoRoot)
  const identity = proofIdentity({
    root: repoRoot,
    allowLocalIdentity: options.allowLocalIdentity ?? true,
  })

  const expectedBundles: ("coreutils" | "findutils")[] = []
  if (options.missingPeer !== PAIR_PEERS.coreutils) expectedBundles.push("coreutils")
  if (options.missingPeer !== PAIR_PEERS.findutils) expectedBundles.push("findutils")

  if (options.downloadReceiptPath) {
    verifyDownloadReceiptBindings(
      options.downloadReceiptPath,
      expectedBundles,
      identity.sourceCommit,
    )
  }

  const bundleOptions = {
    repoRoot,
    expectedSdkLockSha256: sdkLockSha256,
    expectedWaffleHostInterface: lock.runtime.waffleHostInterface,
    expectedSourceCommit: identity.sourceCommit,
    ...(identity.runId ? { expectedRunId: identity.runId } : {}),
    ...(identity.runAttempt ? { expectedRunAttempt: identity.runAttempt } : {}),
  }

  let coreutilsBundle: VerifiedFamilyBundle | undefined
  let findutilsBundle: VerifiedFamilyBundle | undefined
  if (expectedBundles.includes("coreutils")) {
    coreutilsBundle = verifyFamilyBundleDirectory(
      join(options.bundlesDir, "coreutils"),
      "coreutils",
      bundleOptions,
    )
  }
  if (expectedBundles.includes("findutils")) {
    findutilsBundle = verifyFamilyBundleDirectory(
      join(options.bundlesDir, "findutils"),
      "findutils",
      bundleOptions,
    )
  }

  const scratch = mkdtempSync(join(tmpdir(), "waffle-pair-qualify-"))
  try {
    let echoEvidence: EchoPairEvidenceReceipt
    let echoDistDir: string
    let xargsReceipt: XargsArtifactReceipt
    let xargsDir: string

    if (coreutilsBundle && findutilsBundle) {
      echoDistDir = coreutilsBundle.publicDir
      echoEvidence = verifyEchoPairEvidence(
        join(coreutilsBundle.bundleDir, "evidence", "pair-evidence"),
        echoDistDir,
        {
          root: repoRoot,
          expectedIdentity: identity,
          allowLocalIdentity: options.allowLocalIdentity,
        },
      )
      xargsDir = join(findutilsBundle.bundleDir, "evidence", "pair-evidence")
      xargsReceipt = verifyXargsArtifact(xargsDir, {
        root: repoRoot,
        expectedIdentity: identity,
        expectedEnvironment: echoEvidence.environment,
        verifyRecordedEnvironmentOnly: true,
        allowLocalIdentity: options.allowLocalIdentity,
      }).receipt
    } else if (coreutilsBundle) {
      echoDistDir = coreutilsBundle.publicDir
      echoEvidence = verifyEchoPairEvidence(
        join(coreutilsBundle.bundleDir, "evidence", "pair-evidence"),
        echoDistDir,
        {
          root: repoRoot,
          expectedIdentity: identity,
          allowLocalIdentity: options.allowLocalIdentity,
        },
      )
      runCmd("bun", ["run", "build:xargs"], {
        cwd: join(repoRoot, "packages", "findutils"),
        env: cleanEnv,
      })
      xargsDir = join(scratch, "xargs-fixture")
      writeXargsArtifact(xargsDir, {
        root: repoRoot,
        allowLocalIdentity: options.allowLocalIdentity,
      })
      xargsReceipt = verifyXargsArtifact(xargsDir, {
        root: repoRoot,
        expectedIdentity: identity,
        verifyRecordedEnvironmentOnly: true,
        allowLocalIdentity: options.allowLocalIdentity,
      }).receipt
    } else {
      assert.ok(findutilsBundle, "Expected at least one pair bundle to be present")
      xargsDir = join(findutilsBundle.bundleDir, "evidence", "pair-evidence")
      xargsReceipt = verifyXargsArtifact(xargsDir, {
        root: repoRoot,
        expectedIdentity: identity,
        verifyRecordedEnvironmentOnly: true,
        allowLocalIdentity: options.allowLocalIdentity,
      }).receipt
      runCmd("bun", ["run", "build:echo"], {
        cwd: join(repoRoot, "packages", "coreutils"),
        env: cleanEnv,
      })
      echoDistDir = join(repoRoot, "packages", "coreutils", "dist")
      echoEvidence = writeEchoPairEvidence(join(scratch, "echo-fixture"), {
        root: repoRoot,
        allowLocalIdentity: options.allowLocalIdentity,
      })
    }

    runCmd("bun", ["test", "tests/echo-wasi.test.ts"], {
      cwd: join(repoRoot, "packages", "coreutils"),
      env: {
        ...cleanEnv,
        ECHO_XARGS_ARTIFACT: xargsDir,
        ECHO_COREUTILS_DIST: echoDistDir,
      },
    })

    const receipt: PairQualificationReceipt = {
      schema: PAIR_QUALIFICATION_SCHEMA,
      sourceCommit: identity.sourceCommit,
      runId: identity.runId,
      runAttempt: identity.runAttempt,
      missingPeer: options.missingPeer,
      sdkLockSha256,
      coreutilsBundleManifestSha256: coreutilsBundle?.manifestSha256 ?? null,
      findutilsBundleManifestSha256: findutilsBundle?.manifestSha256 ?? null,
      echoGuestSha256: echoEvidence.echoGuest.sha256,
      xargsGuestSha256: xargsReceipt.guest.sha256,
      passed: true,
    }

    if (options.outputPath) {
      mkdirSync(dirname(options.outputPath), { recursive: true })
      writeFileSync(options.outputPath, `${JSON.stringify(receipt, null, 2)}\n`)
    }
    return receipt
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const args = parsePairQualifyArgs(process.argv.slice(2))
  const receipt = runPairQualification({
    bundlesDir: args.bundlesDir,
    downloadReceiptPath: args.downloadReceiptPath,
    missingPeer: args.missingPeer,
    outputPath: args.outputPath,
  })
  console.log(JSON.stringify(receipt, null, 2))
}
