import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertLowerHex40,
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  parseStrictJson,
} from "../tools/json-strict.ts";
import { FAMILY, type KnownFamily } from "../tools/release-schema.ts";
import {
  HARDWARE_PROFILE,
  QUALIFICATION_POLICY_BY_FAMILY,
  SCENE_MATRIX_SUITE,
  type HardwareProfile,
  type HardwareRequirement,
  type KnownLimitation,
} from "./qualification-policy.ts";
import { assertBoolean, assertCount, parseRecordOf } from "./evidence-parse.ts";
import {
  findRegressions,
  parseKnownFailures,
  summarizeKnownFailure,
  type KnownFailure,
} from "./known-scene-failure.ts";
import {
  ADAPTER_IDENTITY_KEYS,
  parseAdapterIdentity,
  parseBrowser,
  parseSkippedTests,
  scoreSceneMatrix,
  type SkippedTest,
} from "./scene-matrix.ts";

export const HARDWARE_RECEIPT_SCHEMA = "waffle-hardware-qualification/4" as const;
/** Repo-root directory of committed receipts; outside every family's build inputs. */
export const HARDWARE_RECEIPT_ROOT = "qualification/hardware";
/**
 * `known-limitation` means that every test that did not pass is skipped or a known failure. It is
 * not a pass.
 */
export const HARDWARE_VERDICT = {
  PASS: "pass",
  KNOWN_LIMITATION: "known-limitation",
  FAIL: "fail",
} as const;
export type HardwareVerdict = (typeof HARDWARE_VERDICT)[keyof typeof HARDWARE_VERDICT];

/** What `emit` reads: a receipt without the fields that are always derived. */
const RECEIPT_BODY_KEYS: readonly string[] = [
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
];
const RECEIPT_KEYS = RECEIPT_BODY_KEYS.concat("sceneInventorySha256", "verdict");
const ADAPTER_KEYS = [...ADAPTER_IDENTITY_KEYS, "limits"] as const;
const GL_KEYS = ["version", "profile", "checks"] as const;
const ERROR_KEYS = ["webgpu", "bindFailed"] as const;
const SUITE_KEYS = ["name", "planned", "passed", "failed", "skipped", "knownFailures"] as const;
const KNOWN_FAMILY_SET: ReadonlySet<string> = new Set(Object.values(FAMILY));
const HARDWARE_PROFILE_SET: ReadonlySet<string> = new Set(Object.values(HARDWARE_PROFILE));
const VERDICT_SET: ReadonlySet<string> = new Set(Object.values(HARDWARE_VERDICT));
const GIT_IS_ANCESTOR_FALSE = 1;
const CLI_COMMAND = { EMIT: "emit", VALIDATE: "validate" } as const;
const STDIN_PATH = "-";

export interface HardwareSuiteResult {
  readonly name: string;
  readonly planned: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: readonly SkippedTest[];
  readonly knownFailures: readonly KnownFailure[];
}

export interface HardwareQualificationReceipt {
  readonly schema: typeof HARDWARE_RECEIPT_SCHEMA;
  readonly family: KnownFamily;
  readonly profile: HardwareProfile;
  readonly sourceCommit: string;
  readonly program: string;
  readonly wasmSha256: string;
  readonly browser: { readonly name: string; readonly version: string };
  readonly adapter: {
    readonly vendor: string;
    readonly architecture: string;
    readonly description: string;
    readonly limits: Readonly<Record<string, number>>;
  };
  readonly gl: {
    readonly version: string;
    readonly profile: string;
    readonly checks: Readonly<Record<string, boolean>>;
  };
  readonly errors: { readonly webgpu: number; readonly bindFailed: number };
  readonly suites: readonly HardwareSuiteResult[];
  readonly benchmarks: Readonly<Record<string, number>>;
  /** Digest of the plan behind `SCENE_MATRIX_SUITE`, or null for a family without that suite. */
  readonly sceneInventorySha256: string | null;
  readonly verdict: HardwareVerdict;
}

type HardwareReceiptBody = Omit<HardwareQualificationReceipt, "sceneInventorySha256" | "verdict">;
type EvidenceRequirement = Omit<HardwareRequirement, "profiles">;

/**
 * The tests of one receipt suite that did not pass for one known limitation, as release assembly and
 * `validate` report them.
 */
export interface KnownLimitationReport {
  readonly family: KnownFamily;
  readonly profile: HardwareProfile;
  readonly suite: string;
  readonly limitation: string;
  readonly reason: string;
  readonly skippedCount: number;
  readonly skippedTests: readonly Pick<SkippedTest, "test" | "evidence">[];
  readonly knownFailures: readonly KnownFailure[];
}

export interface HardwareReceiptFile {
  readonly path: string;
  readonly text: string;
}

export interface VerifyHardwareQualificationOptions {
  readonly family: KnownFamily;
  readonly requirement: HardwareRequirement;
  /** Released raw `.wasm` sha256 by program id. */
  readonly releasedWasmSha256: ReadonlyMap<string, string>;
  readonly receipts: readonly HardwareReceiptFile[];
  /** True when `commit` is the release commit or one of its ancestors. */
  readonly isReleaseAncestor: (commit: string) => boolean;
}

function parseFiniteNumber(value: unknown, label: string): number {
  assert.ok(typeof value === "number" && Number.isFinite(value), `${label} must be a number`);
  return value;
}

function parseSuite(value: unknown, label: string): HardwareSuiteResult {
  const suite = assertPlainObject(value, label, SUITE_KEYS);
  const planned = assertCount(suite.planned, `${label}.planned`);
  const passed = assertCount(suite.passed, `${label}.passed`);
  const failed = assertCount(suite.failed, `${label}.failed`);
  const skipped = parseSkippedTests(suite.skipped, `${label}.skipped`);
  const knownFailures = parseKnownFailures(suite.knownFailures, `${label}.knownFailures`);
  assert.equal(
    planned,
    passed + failed + skipped.length + knownFailures.length,
    `${label}.planned disagrees with its passed, failed, skipped and known failing tests`,
  );
  return {
    name: assertNonEmptyString(suite.name, `${label}.name`),
    planned,
    passed,
    failed,
    skipped,
    knownFailures,
  };
}

function parseSuites(value: unknown, label: string): readonly HardwareSuiteResult[] {
  assert.ok(Array.isArray(value) && value.length > 0, `${label} must be a non-empty array`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const suite = parseSuite(entry, `${label}[${index}]`);
    assert.ok(!seen.has(suite.name), `${label} contains duplicate suite "${suite.name}"`);
    seen.add(suite.name);
    return suite;
  });
}

function deriveVerdict(suites: readonly HardwareSuiteResult[]): HardwareVerdict {
  if (suites.some((suite) => suite.failed > 0)) return HARDWARE_VERDICT.FAIL;
  const limited = suites.some((suite) => suite.skipped.length + suite.knownFailures.length > 0);
  if (limited) return HARDWARE_VERDICT.KNOWN_LIMITATION;
  return HARDWARE_VERDICT.PASS;
}

function parseReceiptBody(
  record: Readonly<Record<string, unknown>>,
  label: string,
): HardwareReceiptBody {
  assert.equal(record.schema, HARDWARE_RECEIPT_SCHEMA, `${label}.schema mismatch`);
  const family = assertNonEmptyString(record.family, `${label}.family`);
  assert.ok(KNOWN_FAMILY_SET.has(family), `${label}.family is unknown: "${family}"`);
  const profile = assertNonEmptyString(record.profile, `${label}.profile`);
  assert.ok(HARDWARE_PROFILE_SET.has(profile), `${label}.profile is unknown: "${profile}"`);
  const adapter = assertPlainObject(record.adapter, `${label}.adapter`, ADAPTER_KEYS);
  const gl = assertPlainObject(record.gl, `${label}.gl`, GL_KEYS);
  const errors = assertPlainObject(record.errors, `${label}.errors`, ERROR_KEYS);
  return {
    schema: HARDWARE_RECEIPT_SCHEMA,
    family: family as KnownFamily,
    profile: profile as HardwareProfile,
    sourceCommit: assertLowerHex40(record.sourceCommit, `${label}.sourceCommit`),
    program: assertNonEmptyString(record.program, `${label}.program`),
    wasmSha256: assertLowerHex64(record.wasmSha256, `${label}.wasmSha256`),
    browser: parseBrowser(record.browser, `${label}.browser`),
    adapter: {
      ...parseAdapterIdentity(adapter, `${label}.adapter`),
      limits: parseRecordOf(adapter.limits, `${label}.adapter.limits`, parseFiniteNumber),
    },
    gl: {
      version: assertNonEmptyString(gl.version, `${label}.gl.version`),
      profile: assertNonEmptyString(gl.profile, `${label}.gl.profile`),
      checks: parseRecordOf(gl.checks, `${label}.gl.checks`, assertBoolean),
    },
    errors: {
      webgpu: assertCount(errors.webgpu, `${label}.errors.webgpu`),
      bindFailed: assertCount(errors.bindFailed, `${label}.errors.bindFailed`),
    },
    suites: parseSuites(record.suites, `${label}.suites`),
    benchmarks: parseRecordOf(record.benchmarks, `${label}.benchmarks`, parseFiniteNumber),
  };
}

export function parseHardwareReceipt(text: string, label: string): HardwareQualificationReceipt {
  const record = assertPlainObject(parseStrictJson(text), label, RECEIPT_KEYS);
  const stated = assertNonEmptyString(record.verdict, `${label}.verdict`);
  assert.ok(VERDICT_SET.has(stated), `${label}.verdict is invalid: "${stated}"`);
  const body = parseReceiptBody(record, label);
  const verdict = deriveVerdict(body.suites);
  assert.equal(
    stated,
    verdict,
    `${label}.verdict is "${stated}" but its suites amount to "${verdict}"`,
  );
  const plan = record.sceneInventorySha256;
  const sceneInventorySha256 =
    plan === null ? null : assertLowerHex64(plan, `${label}.sceneInventorySha256`);
  return { ...body, sceneInventorySha256, verdict };
}

function missingNames(required: readonly string[], present: Iterable<string>): string[] {
  const presentSet = new Set(present);
  return required.filter((name) => !presentSet.has(name));
}

function limitationCovers(
  limitation: KnownLimitation,
  receipt: HardwareReceiptBody,
  suite: string,
): boolean {
  return (
    limitation.profile === receipt.profile &&
    limitation.suite === suite &&
    limitation.adapter.vendor === receipt.adapter.vendor &&
    limitation.adapter.architecture === receipt.adapter.architecture
  );
}

function coveringLimitations(
  policy: Pick<HardwareRequirement, "knownLimitations">,
  receipt: HardwareReceiptBody,
  suite: string,
): readonly KnownLimitation[] {
  const { knownLimitations = [] } = policy;
  return knownLimitations.filter((limitation) => limitationCovers(limitation, receipt, suite));
}

/** Only a known limitation of the policy permits a skip. The receipt cannot widen it. */
function assertSkipsCovered(
  suite: HardwareSuiteResult,
  label: string,
  limitations: readonly KnownLimitation[],
): void {
  const permitted = new Set(limitations.filter(({ scene }) => !scene).map(({ id }) => id));
  const uncovered = suite.skipped
    .filter((skip) => !permitted.has(skip.limitation))
    .map((skip) => skip.test);
  assert.deepEqual(
    uncovered,
    [],
    `${label} skips tests in "${suite.name}" that no known limitation covers: ${uncovered}`,
  );
}

/** The known failures must be the ones the policy names for this receipt, and no worse. */
function assertKnownFailuresCovered(
  suite: HardwareSuiteResult,
  label: string,
  limitations: readonly KnownLimitation[],
): void {
  const named = limitations.filter(({ scene }) => scene);
  const uncovered = suite.knownFailures
    .filter(
      ({ test, limitation }) =>
        !named.some(({ id, scene }) => id === limitation && scene?.test === test),
    )
    .map(({ test }) => test);
  assert.deepEqual(
    uncovered,
    [],
    `${label} lists known failures in "${suite.name}" that the policy does not name: ${uncovered}`,
  );
  for (const limitation of named) {
    const failure = suite.knownFailures.find(
      (entry) => entry.limitation === limitation.id && entry.test === limitation.scene?.test,
    );
    assert.ok(
      failure,
      `${label} does not list ${limitation.scene?.test} as a known failure (${limitation.id}). If it passes now, delete the entry from the hardware policy`,
    );
    const regressions = findRegressions(limitation, failure);
    assert.deepEqual(
      regressions,
      [],
      `${label}: ${failure.test} is worse than the known failure ${limitation.id}: ${regressions.join(", ")}`,
    );
  }
}

/** A receipt counts only with no failure and with evidence that covers the requirement. */
function assertQualifies(
  receipt: HardwareQualificationReceipt,
  label: string,
  requirement: EvidenceRequirement,
): void {
  assert.notEqual(receipt.verdict, HARDWARE_VERDICT.FAIL, `${label} verdict is "fail"`);
  assert.equal(
    receipt.sceneInventorySha256,
    requirement.sceneInventorySha256?.[receipt.profile] ?? null,
    `${label} was not scored on the full scene plan in the hardware policy`,
  );
  const checks = Object.entries(receipt.gl.checks);
  assert.ok(checks.length > 0, `${label} passes with no GL checks`);
  const missingChecks = missingNames(
    requirement.glChecks,
    checks.map(([name]) => name),
  );
  assert.deepEqual(missingChecks, [], `${label} is missing required GL checks: ${missingChecks}`);
  const failedChecks = checks.filter(([, passed]) => !passed).map(([name]) => name);
  assert.deepEqual(failedChecks, [], `${label} passes with failing GL checks: ${failedChecks}`);
  assert.equal(receipt.errors.webgpu, 0, `${label} passes with WebGPU errors`);
  assert.equal(receipt.errors.bindFailed, 0, `${label} passes with bind=failed contexts`);
  const missingSuites = missingNames(
    requirement.suites,
    receipt.suites.map((suite) => suite.name),
  );
  assert.deepEqual(missingSuites, [], `${label} is missing required suites: ${missingSuites}`);
  const emptySuites = receipt.suites
    .filter((suite) => suite.passed === 0)
    .map((suite) => suite.name);
  assert.deepEqual(
    emptySuites,
    [],
    `${label} passes with suites that ran no tests: ${emptySuites}`,
  );
  for (const suite of receipt.suites) {
    const limitations = coveringLimitations(requirement, receipt, suite.name);
    assertSkipsCovered(suite, label, limitations);
    assertKnownFailuresCovered(suite, label, limitations);
  }
}

function assertUniqueNames(values: readonly string[], label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    assert.ok(!seen.has(value), `${label} contains duplicate entry "${value}"`);
    seen.add(value);
  }
}

function assertRequirementNamesEvidence(family: KnownFamily, requirement: HardwareRequirement) {
  assertUniqueNames(requirement.profiles, `${family}: hardware requirement profiles`);
  assertUniqueNames(requirement.glChecks, `${family}: hardware requirement glChecks`);
  assertUniqueNames(requirement.suites, `${family}: hardware requirement suites`);
  if (requirement.profiles.length === 0) return;
  assert.ok(
    requirement.glChecks.length > 0,
    `${family}: hardware requirement names profiles but no required GL checks`,
  );
  assert.ok(
    requirement.suites.length > 0,
    `${family}: hardware requirement names profiles but no required suites`,
  );
}

function verifyBoundReceipt(
  receipt: HardwareQualificationReceipt,
  label: string,
  options: VerifyHardwareQualificationOptions,
): void {
  assert.ok(
    options.isReleaseAncestor(receipt.sourceCommit),
    `${label} sourceCommit ${receipt.sourceCommit} is not an ancestor of the release commit`,
  );
  assertQualifies(receipt, label, options.requirement);
}

/**
 * Bind committed hardware receipts to the artifact being released: each required profile
 * needs a receipt for the released wasm sha256, built from an ancestor of the release commit,
 * scored on the policy's scene plan, with no failures and every required GL check and suite.
 * Skips and known failures count only under the requirement's known limitations. Receipts for other
 * artifacts are history and are only parsed.
 */
export function verifyHardwareQualification(
  options: VerifyHardwareQualificationOptions,
): readonly HardwareQualificationReceipt[] {
  const parsed = options.receipts.map((file) => {
    const receipt = parseHardwareReceipt(file.text, file.path);
    assert.equal(
      receipt.family,
      options.family,
      `${file.path} belongs to family ${receipt.family}`,
    );
    return { label: file.path, receipt };
  });
  assertRequirementNamesEvidence(options.family, options.requirement);
  const bound: HardwareQualificationReceipt[] = [];
  for (const profile of options.requirement.profiles) {
    const forProfile = parsed.filter(({ receipt }) => receipt.profile === profile);
    assert.ok(
      forProfile.length > 0,
      `${options.family}: missing hardware receipt for required profile "${profile}"`,
    );
    const forArtifact = forProfile.filter(
      ({ receipt }) => options.releasedWasmSha256.get(receipt.program) === receipt.wasmSha256,
    );
    assert.ok(
      forArtifact.length > 0,
      `${options.family}: no "${profile}" hardware receipt matches the released wasm sha256 (receipts cover ${forProfile.map(({ receipt }) => `${receipt.program}@${receipt.wasmSha256}`).join(", ")})`,
    );
    for (const { label, receipt } of forArtifact) {
      verifyBoundReceipt(receipt, label, options);
      bound.push(receipt);
    }
  }
  return bound;
}

function reportLimitation(
  receipt: HardwareQualificationReceipt,
  suite: HardwareSuiteResult,
  { id, reason }: KnownLimitation,
): readonly KnownLimitationReport[] {
  const skipped = suite.skipped.filter(({ limitation }) => limitation === id);
  const knownFailures = suite.knownFailures.filter(({ limitation }) => limitation === id);
  if (skipped.length + knownFailures.length === 0) return [];
  const report = {
    family: receipt.family,
    profile: receipt.profile,
    suite: suite.name,
    limitation: id,
    reason,
    skippedCount: skipped.length,
    skippedTests: skipped.map(({ test, evidence }) => ({ test, evidence })),
    knownFailures,
  };
  return [report];
}

/** Name every test in verified receipts that did not pass, so a release never presents one as a pass. */
export function reportKnownLimitations(
  bound: readonly HardwareQualificationReceipt[],
  limitations: readonly KnownLimitation[] = [],
): readonly KnownLimitationReport[] {
  return bound.flatMap((receipt) =>
    receipt.suites.flatMap((suite) =>
      limitations.flatMap((limitation) => reportLimitation(receipt, suite, limitation)),
    ),
  );
}

export interface EmitHardwareReceiptOptions {
  /** A receipt without its verdict and, where a scene matrix is required, without that suite. */
  readonly input: string;
  readonly label: string;
  /** Output folders of `run-scenes.py`, for a family whose policy requires a scene matrix. */
  readonly sceneFolders?: readonly string[];
  /** Evidence files for the scenes traced to a known limitation. */
  readonly attributions?: readonly string[];
  readonly glChecks: readonly string[];
  readonly suites: readonly string[];
  /** Those of the family's policy by default. Release assembly always goes by that policy. */
  readonly knownLimitations?: readonly KnownLimitation[];
}

interface SceneSuites {
  readonly suites: readonly HardwareSuiteResult[];
  readonly sceneInventorySha256: string | null;
  readonly failures: readonly string[];
}

/** The scene suite when the family's policy has one. Its counts come only from the scene folders. */
function scoreSceneSuites(
  body: HardwareReceiptBody,
  policy: HardwareRequirement,
  options: EmitHardwareReceiptOptions,
): SceneSuites {
  const { label, sceneFolders = [], attributions = [] } = options;
  assert.ok(
    body.suites.every((suite) => suite.name !== SCENE_MATRIX_SUITE),
    `${label} supplies totals for "${SCENE_MATRIX_SUITE}", which must come from scene folders`,
  );
  if (!policy.sceneInventorySha256) {
    assert.ok(
      sceneFolders.length === 0 && attributions.length === 0,
      `${body.family} has no "${SCENE_MATRIX_SUITE}" suite to score`,
    );
    return { suites: [], sceneInventorySha256: null, failures: [] };
  }
  assert.ok(
    sceneFolders.length > 0,
    `${body.family} requires scene folders for "${SCENE_MATRIX_SUITE}"`,
  );
  const { vendor, architecture, description } = body.adapter;
  const { failures, inventorySha256, ...counts } = scoreSceneMatrix({
    folders: sceneFolders,
    attributions,
    run: {
      profile: body.profile,
      wasmSha256: body.wasmSha256,
      browser: body.browser,
      adapter: { vendor, architecture, description },
    },
    inventorySha256: policy.sceneInventorySha256[body.profile],
    limitations: coveringLimitations(policy, body, SCENE_MATRIX_SUITE),
  });
  const suites = [{ name: SCENE_MATRIX_SUITE, ...counts }];
  return { suites, sceneInventorySha256: inventorySha256, failures };
}

/**
 * Build a receipt from measured results and derive its verdict. A receipt with failures is still
 * written, as a record that release assembly rejects.
 */
export function emitHardwareReceipt(options: EmitHardwareReceiptOptions): {
  readonly receipt: HardwareQualificationReceipt;
  readonly text: string;
  readonly failures: readonly string[];
} {
  const { label, glChecks } = options;
  const record = assertPlainObject(parseStrictJson(options.input), label, RECEIPT_BODY_KEYS);
  const body = parseReceiptBody(record, label);
  const { hardware } = QUALIFICATION_POLICY_BY_FAMILY[body.family];
  const { knownLimitations = hardware.knownLimitations } = options;
  const policy = { ...hardware, knownLimitations };
  const { failures, sceneInventorySha256, ...scenes } = scoreSceneSuites(body, policy, options);
  const suites = body.suites.concat(scenes.suites);
  const receipt = { ...body, suites, sceneInventorySha256, verdict: deriveVerdict(suites) };
  if (receipt.verdict !== HARDWARE_VERDICT.FAIL) {
    assertQualifies(receipt, label, { ...policy, glChecks, suites: options.suites });
  }
  return { receipt, text: `${JSON.stringify(receipt, null, 2)}\n`, failures };
}

export function isGitAncestor(repoRoot: string, commit: string, descendant: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", commit, descendant], {
      cwd: repoRoot,
      stdio: "ignore",
    });
    return true;
  } catch (error) {
    const status = (error as { readonly status?: unknown }).status;
    if (status === GIT_IS_ANCESTOR_FALSE) return false;
    throw new Error(`Cannot resolve hardware receipt sourceCommit ${commit}`, { cause: error });
  }
}

function parseProgramShaFlag(raw: string): readonly [string, string] {
  const eq = raw.indexOf("=");
  assert.ok(eq > 0, `--wasm-sha256 must have the form <program>=<64-hex>, got "${raw}"`);
  const program = assertNonEmptyString(raw.slice(0, eq), "--wasm-sha256 program");
  const sha = assertLowerHex64(raw.slice(eq + 1), "--wasm-sha256 digest");
  return [program, sha];
}

function knownFailureLines(receipt: HardwareQualificationReceipt): readonly string[] {
  const { knownLimitations } = QUALIFICATION_POLICY_BY_FAMILY[receipt.family].hardware;
  const reports = reportKnownLimitations([receipt], knownLimitations);
  return reports.flatMap(({ reason, knownFailures }) =>
    knownFailures.map(
      (failure) =>
        `known failure: ${failure.test}. This run: ${summarizeKnownFailure(failure)}. ${reason}\n`,
    ),
  );
}

function runEmitCli(argv: readonly string[]): void {
  let inputPath: string | undefined;
  let outputPath: string | undefined;
  const sceneFolders: string[] = [];
  const attributions: string[] = [];
  const glChecks: string[] = [];
  const suites: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--input") inputPath = assertNonEmptyString(argv[++index], "--input");
    else if (arg === "--output") outputPath = assertNonEmptyString(argv[++index], "--output");
    else if (arg === "--attribution") attributions.push(assertNonEmptyString(argv[++index], arg));
    else if (arg === "--gl-check") glChecks.push(assertNonEmptyString(argv[++index], "--gl-check"));
    else if (arg === "--suite") suites.push(assertNonEmptyString(argv[++index], "--suite"));
    else if (arg && !arg.startsWith("-")) sceneFolders.push(arg);
    else throw new Error(`Unknown emit argument: ${arg}`);
  }
  assert.ok(inputPath, "emit requires --input <path|->");
  const rawText =
    inputPath === STDIN_PATH ? readFileSync(0, "utf8") : readFileSync(resolve(inputPath), "utf8");
  const formatted = emitHardwareReceipt({
    input: rawText,
    label: inputPath,
    sceneFolders,
    attributions,
    glChecks,
    suites,
  });
  for (const failure of formatted.failures) process.stderr.write(`failed: ${failure}\n`);
  for (const line of knownFailureLines(formatted.receipt)) process.stderr.write(line);
  if (outputPath) {
    const resolved = resolve(outputPath);
    mkdirSync(dirname(resolved), { recursive: true });
    writeFileSync(resolved, formatted.text);
    return;
  }
  process.stdout.write(formatted.text);
}

function runValidateCli(argv: readonly string[]): void {
  let familyRaw: string | undefined;
  let releaseCommit: string | undefined;
  let repoRoot = resolve(import.meta.dirname, "..");
  const profiles: HardwareProfile[] = [];
  const glChecks: string[] = [];
  const suites: string[] = [];
  const wasmShaByProgram = new Map<string, string>();
  const receiptPaths: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--family") familyRaw = assertNonEmptyString(argv[++index], arg);
    else if (arg === "--release-commit") releaseCommit = assertNonEmptyString(argv[++index], arg);
    else if (arg === "--repo-root") repoRoot = resolve(assertNonEmptyString(argv[++index], arg));
    else if (arg === "--profile") {
      const profile = assertNonEmptyString(argv[++index], "--profile");
      assert.ok(HARDWARE_PROFILE_SET.has(profile), `Unknown --profile: "${profile}"`);
      profiles.push(profile as HardwareProfile);
    } else if (arg === "--gl-check") {
      glChecks.push(assertNonEmptyString(argv[++index], "--gl-check"));
    } else if (arg === "--suite") {
      suites.push(assertNonEmptyString(argv[++index], "--suite"));
    } else if (arg === "--wasm-sha256") {
      const [program, sha] = parseProgramShaFlag(assertNonEmptyString(argv[++index], arg));
      assert.ok(!wasmShaByProgram.has(program), `Duplicate --wasm-sha256 for program "${program}"`);
      wasmShaByProgram.set(program, sha);
    } else if (arg && !arg.startsWith("-")) {
      receiptPaths.push(resolve(arg));
    } else {
      throw new Error(`Unknown validate argument: ${arg}`);
    }
  }

  const family = assertNonEmptyString(familyRaw, "--family");
  assert.ok(KNOWN_FAMILY_SET.has(family), `Unknown --family: "${family}"`);
  assert.ok(receiptPaths.length > 0, "validate requires at least one receipt file path");
  assert.ok(profiles.length > 0, "validate requires at least one --profile");
  assert.ok(
    wasmShaByProgram.size > 0,
    "validate requires at least one --wasm-sha256 <program>=<sha256>",
  );
  const resolvedReleaseCommit = releaseCommit
    ? assertLowerHex40(releaseCommit, "--release-commit")
    : assertLowerHex40(
        execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim(),
        "HEAD",
      );
  const receipts: HardwareReceiptFile[] = receiptPaths.map((filePath) => ({
    path: filePath,
    text: readFileSync(filePath, "utf8"),
  }));
  const policy = QUALIFICATION_POLICY_BY_FAMILY[family as KnownFamily].hardware;
  const bound = verifyHardwareQualification({
    family: family as KnownFamily,
    requirement: { ...policy, profiles, glChecks, suites },
    releasedWasmSha256: wasmShaByProgram,
    receipts,
    isReleaseAncestor: (commit) => isGitAncestor(repoRoot, commit, resolvedReleaseCommit),
  });
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        family,
        releaseCommit: resolvedReleaseCommit,
        boundProfiles: bound.map((entry) => entry.profile),
        knownLimitations: reportKnownLimitations(bound, policy.knownLimitations),
      },
      null,
      2,
    )}\n`,
  );
}

function runCli(argv: readonly string[]): void {
  const [command, ...rest] = argv;
  if (command === CLI_COMMAND.EMIT) {
    runEmitCli(rest);
    return;
  }
  if (command === CLI_COMMAND.VALIDATE) {
    runValidateCli(rest);
    return;
  }
  throw new Error(
    `Usage: bun scripts/hardware-qualification-receipt.ts <${CLI_COMMAND.EMIT}|${CLI_COMMAND.VALIDATE}> ...`,
  );
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url;

if (isEntrypoint) {
  runCli(process.argv.slice(2));
}
