/**
 * Reads what the scene matrix harness recorded. Each output directory holds two files:
 *
 *   telemetry.jsonl  one line per Blender invocation: the scenes it ran, the frames it wrote, how
 *                    it ended and its error counters
 *   summary.json     the guest digest, the page and worker adapter proofs and, per category, the
 *                    script's exit code, every scene's reference and native outcome, the invocation
 *                    count and the totals of the error counters
 *
 * The two describe the same run, so they must agree wherever they overlap.
 */
import assert from "node:assert/strict"
import { basename, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  parseStrictJson,
} from "../tools/json-strict.ts"
import {
  assertBoolean,
  assertContainedPath,
  assertCount,
  assertNone,
  indexUnique,
  parseArray,
  readPinnedFile,
} from "./evidence-parse.ts"

const TELEMETRY_FILE = "telemetry.jsonl"
const SUMMARY_FILE = "summary.json"
const BLEND_SUFFIX = ".blend"

const OUTPUT_KEYS = ["directory", "telemetrySha256", "summarySha256"] as const
/** The last two are timing and console noise. They do not affect the score. */
const INVOCATION_KEYS = [
  "category",
  "blends",
  "exitCode",
  "webgpuErrors",
  "bindFailed",
  "drawDeclined",
  "pageErrorCount",
  "crashed",
  "timedOut",
  "outputFiles",
  "wallMs",
  "consoleErrorCount",
] as const
const SUMMARY_KEYS = ["blenderWasm", "blenderSha256", "adapter", "batch", "categories"] as const
const ADAPTER_SIDES = ["page", "worker"] as const
const ADAPTER_PROOF_KEYS = [
  "vendor",
  "architecture",
  "device",
  "description",
  "isFallbackAdapter",
  "features",
  "limits",
] as const
const CATEGORY_KEYS = [
  "category",
  "exitCode",
  "wallMs",
  "vsReference",
  "vsNative526",
  "telemetry",
] as const
const HEALTH_TOTALS = [
  "webgpuErrors",
  "bindFailed",
  "drawDeclined",
  "pageErrors",
  "timedOut",
  "crashed",
] as const
const TOTAL_KEYS = ["invocations", ...HEALTH_TOTALS] as const
const NATIVE_KEYS = ["compared", "passed", "failed", "missingNative", "failedTests"] as const
const NATIVE_FAILURE_KEYS = ["test", "maxError", "overThreshold"] as const
/** The harness keeps the image tool's line, such as `162 pixels (0.247%) over 0.03137255`. */
const PIXELS_OVER_THRESHOLD = /^(\d+) pixels \(.*\) over \S+$/

/** Blender's test script exits with 1 when a reference test failed, and with 0 when none did. */
const TEST_SCRIPT_EXIT = { PASSED: 0, TESTS_FAILED: 1 } as const

/** What Blender's reference test said about a scene, by the harness's field name. */
export const REFERENCE_OUTCOME = {
  PASSED: "passed",
  VERIFY_FAILED: "verifyFailed",
  CRASHED: "crashed",
  NO_OUTPUT: "noOutput",
} as const
type ReferenceOutcome = (typeof REFERENCE_OUTCOME)[keyof typeof REFERENCE_OUTCOME]
const REFERENCE_OUTCOMES = Object.values(REFERENCE_OUTCOME)
const REFERENCE_FAILED = "failed"
const REFERENCE_KEYS = [...REFERENCE_OUTCOMES, REFERENCE_FAILED].flatMap((outcome) => [
  outcome,
  `${outcome}Tests`,
])

/** One harness output directory, relative to the matrix document, with the digest of each file. */
export interface HarnessOutput {
  readonly directory: string
  readonly telemetrySha256: string
  readonly summarySha256: string
}

export interface RecordedScene {
  readonly scene: string
  readonly reference: ReferenceOutcome
  /** Pixels over the threshold if the native comparison failed, otherwise null. */
  readonly nativeFailingPixels: number | null
}

export interface ReadHarnessOptions {
  readonly matrixPath: string
  /** The guest and adapter of the receipt being emitted. */
  readonly wasmSha256: string
  readonly adapter: { readonly vendor: string; readonly architecture: string }
  /** Scenes the plan makes eligible for native comparison. */
  readonly nativeScenes: ReadonlySet<string>
}

interface InvokedScene {
  readonly scene: string
  readonly wroteFrame: boolean
}

interface Summary {
  readonly invocations: number
  readonly scenes: readonly RecordedScene[]
}

export function parseHarnessOutput(value: unknown, label: string): HarnessOutput {
  const output = assertPlainObject(value, label, OUTPUT_KEYS)
  return {
    directory: assertContainedPath(output.directory, `${label}.directory`),
    telemetrySha256: assertLowerHex64(output.telemetrySha256, `${label}.telemetrySha256`),
    summarySha256: assertLowerHex64(output.summarySha256, `${label}.summarySha256`),
  }
}

export function renderedFrame(reference: ReferenceOutcome): boolean {
  return reference === REFERENCE_OUTCOME.PASSED || reference === REFERENCE_OUTCOME.VERIFY_FAILED
}

function assertInteger(value: unknown, label: string): number {
  assert.ok(typeof value === "number" && Number.isSafeInteger(value), `${label} must be an integer`)
  return value
}

function invocationProblems(
  invocation: Readonly<Record<string, unknown>>,
  label: string,
): readonly string[] {
  const problems: readonly (readonly [string, boolean])[] = [
    ["non-zero exit", assertInteger(invocation.exitCode, `${label}.exitCode`) !== 0],
    ["timeout", assertBoolean(invocation.timedOut, `${label}.timedOut`)],
    ["crash", assertBoolean(invocation.crashed, `${label}.crashed`)],
    ["WebGPU errors", assertCount(invocation.webgpuErrors, `${label}.webgpuErrors`) > 0],
    ["failed bindings", assertCount(invocation.bindFailed, `${label}.bindFailed`) > 0],
    ["declined draws", assertCount(invocation.drawDeclined, `${label}.drawDeclined`) > 0],
    ["page errors", assertCount(invocation.pageErrorCount, `${label}.pageErrorCount`) > 0],
  ]
  return problems.filter(([, present]) => present).map(([problem]) => problem)
}

/** The harness renders frame 1 of `<scene>.blend` to this file. */
function frameFile(scene: string): string {
  return `tmp_${scene}0001.png`
}

/** Returns the scenes one invocation ran. A probe has no category and runs none. */
function parseCleanInvocation(value: unknown, label: string): readonly InvokedScene[] {
  const invocation = assertPlainObject(value, label, INVOCATION_KEYS)
  const blends = parseArray(invocation.blends, `${label}.blends`, assertNonEmptyString)
  const subject = blends.length > 0 ? `${String(invocation.category)}: ${blends}` : "probe"
  const problems = invocationProblems(invocation, label)
  assertNone(problems, `${label} (${subject}) did not end cleanly: ${problems}`)
  if (blends.length === 0) return []
  const category = assertNonEmptyString(invocation.category, `${label}.category`)
  const outputs = parseArray(invocation.outputFiles, `${label}.outputFiles`, assertNonEmptyString)
  const written = new Set(outputs.map((path) => basename(path)))
  return blends.map((blend) => {
    assert.ok(blend.endsWith(BLEND_SUFFIX), `${label} names "${blend}", which is not a .blend file`)
    const scene = blend.slice(0, -BLEND_SUFFIX.length)
    return { scene: `${category}/${scene}`, wroteFrame: written.has(frameFile(scene)) }
  })
}

function assertSameHardware(value: unknown, label: string, options: ReadHarnessOptions): void {
  const adapter = assertPlainObject(value, label, ADAPTER_SIDES)
  const { page, worker } = adapter
  assert.ok(isDeepStrictEqual(page, worker), `${label} differs between page and worker`)
  const proof = assertPlainObject(page, `${label}.page`, ADAPTER_PROOF_KEYS)
  const found = `${String(proof.vendor)}/${String(proof.architecture)}`
  const expected = `${options.adapter.vendor}/${options.adapter.architecture}`
  assert.ok(found === expected, `${label} is ${found} but the receipt says ${expected}`)
  assert.ok(proof.isFallbackAdapter === false, `${label} is a fallback adapter`)
}

/** Read one `<outcome>Tests` list and hold it to the count beside it. */
function parseOutcomeTests(
  report: Readonly<Record<string, unknown>>,
  outcome: string,
  label: string,
): readonly string[] {
  const field = `${label}.${outcome}`
  const tests = parseArray(report[`${outcome}Tests`], `${field}Tests`, assertNonEmptyString)
  const count = assertCount(report[outcome], field)
  assert.ok(count === tests.length, `${field} is ${count} but it lists ${tests.length} tests`)
  return tests
}

function parseReferenceOutcomes(
  value: unknown,
  label: string,
): ReadonlyMap<string, ReferenceOutcome> {
  const report = assertPlainObject(value, label, REFERENCE_KEYS)
  const entries = REFERENCE_OUTCOMES.flatMap((outcome) =>
    parseOutcomeTests(report, outcome, label).map((test) => [test, outcome] as const),
  )
  indexUnique(entries, ([test]) => test, label)
  const failed = parseOutcomeTests(report, REFERENCE_FAILED, label)
  const explained = entries
    .filter(([, outcome]) => outcome !== REFERENCE_OUTCOME.PASSED)
    .map(([test]) => test)
  assert.ok(
    isDeepStrictEqual(failed.toSorted(), explained.toSorted()),
    `${label}.failedTests disagrees with its lists of failure causes`,
  )
  return new Map(entries)
}

function parseNativeFailure(value: unknown, label: string): readonly [string, number] {
  const failure = assertPlainObject(value, label, NATIVE_FAILURE_KEYS)
  const detail = assertNonEmptyString(failure.overThreshold, `${label}.overThreshold`)
  const pixels = PIXELS_OVER_THRESHOLD.exec(detail)?.[1]
  assert.ok(pixels, `${label}.overThreshold has no pixel count: "${detail}"`)
  return [assertNonEmptyString(failure.test, `${label}.test`), Number(pixels)]
}

/**
 * Failing pixels by native failure. The harness lists no native passes, so its counts must cover
 * exactly the rendered scenes that the plan makes eligible.
 */
function parseNativeFailures(
  value: unknown,
  label: string,
  eligible: ReadonlySet<string>,
  renderedCount: number,
): ReadonlyMap<string, number> {
  const report = assertPlainObject(value, label, NATIVE_KEYS)
  const failures = parseArray(report.failedTests, `${label}.failedTests`, parseNativeFailure)
  const pixels = new Map(indexUnique(failures, ([test]) => test, label).values())
  const expected = {
    compared: eligible.size,
    passed: eligible.size - pixels.size,
    failed: pixels.size,
    missingNative: renderedCount - eligible.size,
  }
  for (const [field, count] of Object.entries(expected)) {
    const recorded = assertCount(report[field], `${label}.${field}`)
    assert.ok(recorded === count, `${label}.${field} is ${recorded}, expected ${count}`)
  }
  const ineligible = Array.from(pixels.keys()).filter((test) => !eligible.has(test))
  assertNone(ineligible, `${label}.failedTests names scenes it cannot have compared: ${ineligible}`)
  return pixels
}

/** Check the category's totals and return its invocation count. */
function parseHealthyTotals(value: unknown, label: string): number {
  const totals = assertPlainObject(value, label, TOTAL_KEYS)
  const problems = HEALTH_TOTALS.filter((name) => assertCount(totals[name], `${label}.${name}`) > 0)
  assertNone(problems, `${label} did not end cleanly: ${problems}`)
  return assertCount(totals.invocations, `${label}.invocations`)
}

function parseCategory(value: unknown, label: string, options: ReadHarnessOptions): Summary {
  const entry = assertPlainObject(value, label, CATEGORY_KEYS)
  const category = assertNonEmptyString(entry.category, `${label}.category`)
  const invocations = parseHealthyTotals(entry.telemetry, `${label}.telemetry`)
  const outcomes = parseReferenceOutcomes(entry.vsReference, `${label}.vsReference`)
  const tests = Array.from(outcomes)

  const anyFailed = tests.some(([, reference]) => reference !== REFERENCE_OUTCOME.PASSED)
  const expectedExit = anyFailed ? TEST_SCRIPT_EXIT.TESTS_FAILED : TEST_SCRIPT_EXIT.PASSED
  const exitCode = assertInteger(entry.exitCode, `${label}.exitCode`)
  assert.ok(
    exitCode === expectedExit,
    `${label}.exitCode is ${exitCode}, but its test results account for ${expectedExit}`,
  )

  const rendered = tests.filter(([, reference]) => renderedFrame(reference)).map(([test]) => test)
  const eligible = rendered.filter((test) => options.nativeScenes.has(`${category}/${test}`))
  const failures = parseNativeFailures(
    entry.vsNative526,
    `${label}.vsNative526`,
    new Set(eligible),
    rendered.length,
  )
  const scenes = tests.map(([test, reference]) => ({
    scene: `${category}/${test}`,
    reference,
    nativeFailingPixels: failures.get(test) ?? null,
  }))
  return { invocations, scenes }
}

function parseSummary(text: string, label: string, options: ReadHarnessOptions): Summary {
  const summary = assertPlainObject(parseStrictJson(text), label, SUMMARY_KEYS)
  const guest = assertLowerHex64(summary.blenderSha256, `${label}.blenderSha256`)
  assert.ok(
    guest === options.wasmSha256,
    `${label} ran guest ${guest} but the receipt says ${options.wasmSha256}`,
  )
  assertSameHardware(summary.adapter, `${label}.adapter`, options)
  const categories = parseArray(summary.categories, `${label}.categories`, (entry, entryLabel) =>
    parseCategory(entry, entryLabel, options),
  )
  return {
    invocations: categories.reduce((sum, { invocations }) => sum + invocations, 0),
    scenes: categories.flatMap(({ scenes }) => scenes),
  }
}

/** Read one output directory and return the outcome of every scene it ran. */
export function readHarnessOutput(
  output: HarnessOutput,
  options: ReadHarnessOptions,
): readonly RecordedScene[] {
  const telemetryFile = join(output.directory, TELEMETRY_FILE)
  const summaryFile = join(output.directory, SUMMARY_FILE)
  const read = (file: string, sha256: string) =>
    readPinnedFile({ file, sha256 }, options.matrixPath).toString("utf8")

  const summary = parseSummary(read(summaryFile, output.summarySha256), summaryFile, options)
  const lines = read(telemetryFile, output.telemetrySha256).trimEnd().split("\n")
  assert.ok(
    lines.length === summary.invocations,
    `${telemetryFile} has ${lines.length} invocations but the harness counted ${summary.invocations}`,
  )
  const invoked = lines.flatMap((line, index) =>
    parseCleanInvocation(parseStrictJson(line), `${telemetryFile}:${index + 1}`),
  )

  const ran = indexUnique(invoked, (entry) => entry.scene, telemetryFile)
  for (const { scene, reference } of summary.scenes) {
    const invocation = ran.get(scene)
    assert.ok(invocation, `${summaryFile} records "${scene}", which ${telemetryFile} never ran`)
    ran.delete(scene)
    assert.ok(
      invocation.wroteFrame === renderedFrame(reference),
      `${summaryFile} records "${scene}" as ${reference}, which disagrees with the frames in ${telemetryFile}`,
    )
  }
  const unrecorded = Array.from(ran.keys())
  assertNone(unrecorded, `${summaryFile} has no outcome for scenes that ran: ${unrecorded}`)
  return summary.scenes
}
