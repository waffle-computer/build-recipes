import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  assertLowerHex40,
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  parseStrictJson,
} from "../tools/json-strict.ts"
import { FAMILY, type KnownFamily } from "../tools/release-schema.ts"
import {
  HARDWARE_PROFILE,
  type HardwareProfile,
  type HardwareRequirement,
} from "./qualification-policy.ts"

export const HARDWARE_RECEIPT_SCHEMA = "waffle-hardware-qualification/1" as const
/** Repo-root directory of committed receipts; outside every family's build inputs. */
export const HARDWARE_RECEIPT_ROOT = "qualification/hardware"
export const HARDWARE_VERDICT = { PASS: "pass", FAIL: "fail" } as const
export type HardwareVerdict = (typeof HARDWARE_VERDICT)[keyof typeof HARDWARE_VERDICT]

const RECEIPT_KEYS = [
  "schema",
  "family",
  "profile",
  "sourceCommit",
  "program",
  "wasmSha256",
  "browser",
  "adapter",
  "gl",
  "errors",
  "suites",
  "benchmarks",
  "verdict",
] as const
const BROWSER_KEYS = ["name", "version"] as const
const ADAPTER_KEYS = ["vendor", "architecture", "description", "limits"] as const
const GL_KEYS = ["version", "profile", "checks"] as const
const ERROR_KEYS = ["webgpu", "bindFailed"] as const
const SUITE_KEYS = ["name", "passed", "failed"] as const
const KNOWN_FAMILY_SET: ReadonlySet<string> = new Set(Object.values(FAMILY))
const HARDWARE_PROFILE_SET: ReadonlySet<string> = new Set(Object.values(HARDWARE_PROFILE))
const VERDICT_SET: ReadonlySet<string> = new Set(Object.values(HARDWARE_VERDICT))
const GIT_IS_ANCESTOR_FALSE = 1
const CLI_COMMAND = { EMIT: "emit", VALIDATE: "validate" } as const
const STDIN_PATH = "-"

export interface HardwareSuiteResult {
  readonly name: string
  readonly passed: number
  readonly failed: number
}

export interface HardwareQualificationReceipt {
  readonly schema: typeof HARDWARE_RECEIPT_SCHEMA
  readonly family: KnownFamily
  readonly profile: HardwareProfile
  readonly sourceCommit: string
  readonly program: string
  readonly wasmSha256: string
  readonly browser: { readonly name: string; readonly version: string }
  readonly adapter: {
    readonly vendor: string
    readonly architecture: string
    readonly description: string
    readonly limits: Readonly<Record<string, number>>
  }
  readonly gl: {
    readonly version: string
    readonly profile: string
    readonly checks: Readonly<Record<string, boolean>>
  }
  readonly errors: { readonly webgpu: number; readonly bindFailed: number }
  readonly suites: readonly HardwareSuiteResult[]
  readonly benchmarks: Readonly<Record<string, number>>
  readonly verdict: HardwareVerdict
}

export interface HardwareReceiptFile {
  readonly path: string
  readonly text: string
}

export interface VerifyHardwareQualificationOptions {
  readonly family: KnownFamily
  readonly requirement: HardwareRequirement
  /** Released raw `.wasm` sha256 by program id. */
  readonly releasedWasmSha256: ReadonlyMap<string, string>
  readonly receipts: readonly HardwareReceiptFile[]
  /** True when `commit` is the release commit or one of its ancestors. */
  readonly isReleaseAncestor: (commit: string) => boolean
}

function assertCount(value: unknown, label: string): number {
  assert.ok(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    `${label} must be a non-negative safe integer`,
  )
  return value
}

function parseRecordOf<T>(
  value: unknown,
  label: string,
  parseValue: (entry: unknown, entryLabel: string) => T,
): Readonly<Record<string, T>> {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `${label} must be a JSON object`,
  )
  const parsed: Record<string, T> = {}
  for (const [key, entry] of Object.entries(value)) {
    parsed[key] = parseValue(entry, `${label}.${key}`)
  }
  return parsed
}

function parseFiniteNumber(value: unknown, label: string): number {
  assert.ok(typeof value === "number" && Number.isFinite(value), `${label} must be a number`)
  return value
}

function parseBoolean(value: unknown, label: string): boolean {
  assert.equal(typeof value, "boolean", `${label} must be a boolean`)
  return value as boolean
}

function parseSuites(value: unknown, label: string): readonly HardwareSuiteResult[] {
  assert.ok(Array.isArray(value) && value.length > 0, `${label} must be a non-empty array`)
  const seen = new Set<string>()
  return value.map((entry, index) => {
    const suite = assertPlainObject(entry, `${label}[${index}]`, SUITE_KEYS)
    const suiteName = assertNonEmptyString(suite.name, `${label}[${index}].name`)
    assert.ok(!seen.has(suiteName), `${label} contains duplicate suite "${suiteName}"`)
    seen.add(suiteName)
    return {
      name: suiteName,
      passed: assertCount(suite.passed, `${label}[${index}].passed`),
      failed: assertCount(suite.failed, `${label}[${index}].failed`),
    }
  })
}

export function parseHardwareReceipt(text: string, label: string): HardwareQualificationReceipt {
  const record = assertPlainObject(parseStrictJson(text), label, RECEIPT_KEYS)
  assert.equal(record.schema, HARDWARE_RECEIPT_SCHEMA, `${label}.schema mismatch`)
  const family = assertNonEmptyString(record.family, `${label}.family`)
  assert.ok(KNOWN_FAMILY_SET.has(family), `${label}.family is unknown: "${family}"`)
  const profile = assertNonEmptyString(record.profile, `${label}.profile`)
  assert.ok(HARDWARE_PROFILE_SET.has(profile), `${label}.profile is unknown: "${profile}"`)
  const verdict = assertNonEmptyString(record.verdict, `${label}.verdict`)
  assert.ok(VERDICT_SET.has(verdict), `${label}.verdict is invalid: "${verdict}"`)
  const browser = assertPlainObject(record.browser, `${label}.browser`, BROWSER_KEYS)
  const adapter = assertPlainObject(record.adapter, `${label}.adapter`, ADAPTER_KEYS)
  const gl = assertPlainObject(record.gl, `${label}.gl`, GL_KEYS)
  const errors = assertPlainObject(record.errors, `${label}.errors`, ERROR_KEYS)
  return {
    schema: HARDWARE_RECEIPT_SCHEMA,
    family: family as KnownFamily,
    profile: profile as HardwareProfile,
    sourceCommit: assertLowerHex40(record.sourceCommit, `${label}.sourceCommit`),
    program: assertNonEmptyString(record.program, `${label}.program`),
    wasmSha256: assertLowerHex64(record.wasmSha256, `${label}.wasmSha256`),
    browser: {
      name: assertNonEmptyString(browser.name, `${label}.browser.name`),
      version: assertNonEmptyString(browser.version, `${label}.browser.version`),
    },
    adapter: {
      vendor: assertNonEmptyString(adapter.vendor, `${label}.adapter.vendor`),
      architecture: assertNonEmptyString(adapter.architecture, `${label}.adapter.architecture`),
      description: assertNonEmptyString(adapter.description, `${label}.adapter.description`),
      limits: parseRecordOf(adapter.limits, `${label}.adapter.limits`, parseFiniteNumber),
    },
    gl: {
      version: assertNonEmptyString(gl.version, `${label}.gl.version`),
      profile: assertNonEmptyString(gl.profile, `${label}.gl.profile`),
      checks: parseRecordOf(gl.checks, `${label}.gl.checks`, parseBoolean),
    },
    errors: {
      webgpu: assertCount(errors.webgpu, `${label}.errors.webgpu`),
      bindFailed: assertCount(errors.bindFailed, `${label}.errors.bindFailed`),
    },
    suites: parseSuites(record.suites, `${label}.suites`),
    benchmarks: parseRecordOf(record.benchmarks, `${label}.benchmarks`, parseFiniteNumber),
    verdict: verdict as HardwareVerdict,
  }
}

function missingNames(required: readonly string[], present: Iterable<string>): string[] {
  const presentSet = new Set(present)
  return required.filter((name) => !presentSet.has(name))
}

/** A `pass` verdict counts only with non-empty evidence that covers the requirement. */
function assertPassingVerdict(
  receipt: HardwareQualificationReceipt,
  label: string,
  requirement: HardwareRequirement,
): void {
  assert.equal(receipt.verdict, HARDWARE_VERDICT.PASS, `${label} verdict is "${receipt.verdict}"`)
  const checks = Object.entries(receipt.gl.checks)
  assert.ok(checks.length > 0, `${label} passes with no GL checks`)
  const missingChecks = missingNames(
    requirement.glChecks,
    checks.map(([name]) => name),
  )
  assert.deepEqual(missingChecks, [], `${label} is missing required GL checks: ${missingChecks}`)
  const failedChecks = checks.filter(([, passed]) => !passed).map(([name]) => name)
  assert.deepEqual(failedChecks, [], `${label} passes with failing GL checks: ${failedChecks}`)
  assert.equal(receipt.errors.webgpu, 0, `${label} passes with WebGPU errors`)
  assert.equal(receipt.errors.bindFailed, 0, `${label} passes with bind=failed contexts`)
  const missingSuites = missingNames(
    requirement.suites,
    receipt.suites.map((suite) => suite.name),
  )
  assert.deepEqual(missingSuites, [], `${label} is missing required suites: ${missingSuites}`)
  const emptySuites = receipt.suites
    .filter((suite) => suite.passed === 0)
    .map((suite) => suite.name)
  assert.deepEqual(emptySuites, [], `${label} passes with suites that ran no tests: ${emptySuites}`)
  const failedSuites = receipt.suites.filter((suite) => suite.failed > 0).map((suite) => suite.name)
  assert.deepEqual(failedSuites, [], `${label} passes with failing suites: ${failedSuites}`)
}

function assertUniqueNames(values: readonly string[], label: string): void {
  const seen = new Set<string>()
  for (const value of values) {
    assert.ok(!seen.has(value), `${label} contains duplicate entry "${value}"`)
    seen.add(value)
  }
}

function assertRequirementNamesEvidence(family: KnownFamily, requirement: HardwareRequirement) {
  assertUniqueNames(requirement.profiles, `${family}: hardware requirement profiles`)
  assertUniqueNames(requirement.glChecks, `${family}: hardware requirement glChecks`)
  assertUniqueNames(requirement.suites, `${family}: hardware requirement suites`)
  if (requirement.profiles.length === 0) return
  assert.ok(
    requirement.glChecks.length > 0,
    `${family}: hardware requirement names profiles but no required GL checks`,
  )
  assert.ok(
    requirement.suites.length > 0,
    `${family}: hardware requirement names profiles but no required suites`,
  )
}

function verifyBoundReceipt(
  receipt: HardwareQualificationReceipt,
  label: string,
  options: VerifyHardwareQualificationOptions,
): void {
  assert.ok(
    options.isReleaseAncestor(receipt.sourceCommit),
    `${label} sourceCommit ${receipt.sourceCommit} is not an ancestor of the release commit`,
  )
  assertPassingVerdict(receipt, label, options.requirement)
}

/**
 * Bind committed hardware receipts to the artifact being released: each required profile
 * needs a receipt for the released wasm sha256, built from an ancestor of the release commit,
 * with a passing verdict backed by every required GL check and suite. Receipts for other artifacts are history and are only parsed.
 */
export function verifyHardwareQualification(
  options: VerifyHardwareQualificationOptions,
): readonly HardwareQualificationReceipt[] {
  const parsed = options.receipts.map((file) => {
    const receipt = parseHardwareReceipt(file.text, file.path)
    assert.equal(receipt.family, options.family, `${file.path} belongs to family ${receipt.family}`)
    return { label: file.path, receipt }
  })
  assertRequirementNamesEvidence(options.family, options.requirement)
  const bound: HardwareQualificationReceipt[] = []
  for (const profile of options.requirement.profiles) {
    const forProfile = parsed.filter(({ receipt }) => receipt.profile === profile)
    assert.ok(
      forProfile.length > 0,
      `${options.family}: missing hardware receipt for required profile "${profile}"`,
    )
    const forArtifact = forProfile.filter(
      ({ receipt }) => options.releasedWasmSha256.get(receipt.program) === receipt.wasmSha256,
    )
    assert.ok(
      forArtifact.length > 0,
      `${options.family}: no "${profile}" hardware receipt matches the released wasm sha256 (receipts cover ${forProfile.map(({ receipt }) => `${receipt.program}@${receipt.wasmSha256}`).join(", ")})`,
    )
    for (const { label, receipt } of forArtifact) {
      verifyBoundReceipt(receipt, label, options)
      bound.push(receipt)
    }
  }
  return bound
}

/** Validate and serialize a canonical `waffle-hardware-qualification/1` JSON receipt. */
export function formatHardwareReceipt(
  input: unknown,
  options: {
    readonly label?: string
    readonly requirement?: Pick<HardwareRequirement, "glChecks" | "suites">
  } = {},
): { readonly receipt: HardwareQualificationReceipt; readonly text: string } {
  const label = options.label ?? "hardware-receipt"
  const rawText = typeof input === "string" ? input : JSON.stringify(input)
  const receipt = parseHardwareReceipt(rawText, label)
  if (receipt.verdict === HARDWARE_VERDICT.PASS) {
    assertPassingVerdict(receipt, label, {
      profiles: [receipt.profile],
      glChecks: options.requirement?.glChecks ?? [],
      suites: options.requirement?.suites ?? [],
    })
  }
  return { receipt, text: `${JSON.stringify(receipt, null, 2)}\n` }
}

/** Validate and write a canonical `waffle-hardware-qualification/1` receipt file to disk. */
export function writeHardwareReceipt(
  outputPath: string,
  input: unknown,
  options: {
    readonly requirement?: Pick<HardwareRequirement, "glChecks" | "suites">
  } = {},
): HardwareQualificationReceipt {
  const resolved = resolve(outputPath)
  const { receipt, text } = formatHardwareReceipt(input, {
    label: resolved,
    requirement: options.requirement,
  })
  mkdirSync(dirname(resolved), { recursive: true })
  writeFileSync(resolved, text)
  return receipt
}

export function isGitAncestor(repoRoot: string, commit: string, descendant: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", commit, descendant], {
      cwd: repoRoot,
      stdio: "ignore",
    })
    return true
  } catch (error) {
    const status = (error as { readonly status?: unknown }).status
    if (status === GIT_IS_ANCESTOR_FALSE) return false
    throw new Error(`Cannot resolve hardware receipt sourceCommit ${commit}`, { cause: error })
  }
}

function parseProgramShaFlag(raw: string): readonly [string, string] {
  const eq = raw.indexOf("=")
  assert.ok(eq > 0, `--wasm-sha256 must have the form <program>=<64-hex>, got "${raw}"`)
  const program = assertNonEmptyString(raw.slice(0, eq), "--wasm-sha256 program")
  const sha = assertLowerHex64(raw.slice(eq + 1), "--wasm-sha256 digest")
  return [program, sha]
}

function runEmitCli(argv: readonly string[]): void {
  let inputPath: string | undefined
  let outputPath: string | undefined
  const glChecks: string[] = []
  const suites: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--input") inputPath = assertNonEmptyString(argv[++index], "--input")
    else if (arg === "--output") outputPath = assertNonEmptyString(argv[++index], "--output")
    else if (arg === "--gl-check") glChecks.push(assertNonEmptyString(argv[++index], "--gl-check"))
    else if (arg === "--suite") suites.push(assertNonEmptyString(argv[++index], "--suite"))
    else throw new Error(`Unknown emit argument: ${arg}`)
  }
  assert.ok(inputPath, "emit requires --input <path|->")
  const rawText =
    inputPath === STDIN_PATH ? readFileSync(0, "utf8") : readFileSync(resolve(inputPath), "utf8")
  const formatted = formatHardwareReceipt(rawText, {
    label: inputPath,
    requirement: { glChecks, suites },
  })
  if (outputPath) {
    const resolved = resolve(outputPath)
    mkdirSync(dirname(resolved), { recursive: true })
    writeFileSync(resolved, formatted.text)
    return
  }
  process.stdout.write(formatted.text)
}

function runValidateCli(argv: readonly string[]): void {
  let familyRaw: string | undefined
  let releaseCommit: string | undefined
  let repoRoot = resolve(import.meta.dirname, "..")
  const profiles: HardwareProfile[] = []
  const glChecks: string[] = []
  const suites: string[] = []
  const wasmShaByProgram = new Map<string, string>()
  const receiptPaths: string[] = []

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--family") familyRaw = assertNonEmptyString(argv[++index], arg)
    else if (arg === "--release-commit") releaseCommit = assertNonEmptyString(argv[++index], arg)
    else if (arg === "--repo-root") repoRoot = resolve(assertNonEmptyString(argv[++index], arg))
    else if (arg === "--profile") {
      const profile = assertNonEmptyString(argv[++index], "--profile")
      assert.ok(HARDWARE_PROFILE_SET.has(profile), `Unknown --profile: "${profile}"`)
      profiles.push(profile as HardwareProfile)
    } else if (arg === "--gl-check") {
      glChecks.push(assertNonEmptyString(argv[++index], "--gl-check"))
    } else if (arg === "--suite") {
      suites.push(assertNonEmptyString(argv[++index], "--suite"))
    } else if (arg === "--wasm-sha256") {
      const [program, sha] = parseProgramShaFlag(assertNonEmptyString(argv[++index], arg))
      assert.ok(!wasmShaByProgram.has(program), `Duplicate --wasm-sha256 for program "${program}"`)
      wasmShaByProgram.set(program, sha)
    } else if (arg && !arg.startsWith("-")) {
      receiptPaths.push(resolve(arg))
    } else {
      throw new Error(`Unknown validate argument: ${arg}`)
    }
  }

  const family = assertNonEmptyString(familyRaw, "--family")
  assert.ok(KNOWN_FAMILY_SET.has(family), `Unknown --family: "${family}"`)
  assert.ok(receiptPaths.length > 0, "validate requires at least one receipt file path")
  assert.ok(profiles.length > 0, "validate requires at least one --profile")
  assert.ok(
    wasmShaByProgram.size > 0,
    "validate requires at least one --wasm-sha256 <program>=<sha256>",
  )
  const resolvedReleaseCommit = releaseCommit
    ? assertLowerHex40(releaseCommit, "--release-commit")
    : assertLowerHex40(
        execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim(),
        "HEAD",
      )
  const receipts: HardwareReceiptFile[] = receiptPaths.map((filePath) => ({
    path: filePath,
    text: readFileSync(filePath, "utf8"),
  }))
  const bound = verifyHardwareQualification({
    family: family as KnownFamily,
    requirement: { profiles, glChecks, suites },
    releasedWasmSha256: wasmShaByProgram,
    receipts,
    isReleaseAncestor: (commit) => isGitAncestor(repoRoot, commit, resolvedReleaseCommit),
  })
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        family,
        releaseCommit: resolvedReleaseCommit,
        boundProfiles: bound.map((entry) => entry.profile),
      },
      null,
      2,
    )}\n`,
  )
}

function runCli(argv: readonly string[]): void {
  const [command, ...rest] = argv
  if (command === CLI_COMMAND.EMIT) {
    runEmitCli(rest)
    return
  }
  if (command === CLI_COMMAND.VALIDATE) {
    runValidateCli(rest)
    return
  }
  throw new Error(
    `Usage: bun scripts/hardware-qualification-receipt.ts <${CLI_COMMAND.EMIT}|${CLI_COMMAND.VALIDATE}> ...`,
  )
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  runCli(process.argv.slice(2))
}
