/**
 * Reads one folder that `run-scenes.py` finished and `checkSceneMatrix` accepted:
 *
 *   telemetry.jsonl  one line per Blender invocation: the scenes it ran, the frames it wrote, how
 *                    it ended and its error counters
 *   summary.json     the guest digest, the page and worker adapter proofs and, per category, the
 *                    script's exit code, every scene's reference outcome, every frame's comparisons
 *                    with their failing pixels, the invocation count and the error totals
 *   complete.json    the digest of every frame, already read and checked by `checkSceneMatrix`
 *
 * They describe the same run, so they must agree wherever they overlap.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  parseStrictJson,
} from "../tools/json-strict.ts"
import type {
  CompletionRecord,
  NativeImages,
} from "../packages/blender/tests/scenes/check-scenes.ts"
import {
  assertBoolean,
  assertCount,
  assertNone,
  indexUnique,
  parseArray,
  parseRecordOf,
} from "./evidence-parse.ts"

const TELEMETRY_FILE = "telemetry.jsonl"
const SUMMARY_FILE = "summary.json"
const BLEND_SUFFIX = ".blend"
/** Frames and images are 8-bit PNG files, whose channels `oiiotool` reads as 0 to 1. */
const MAX_CHANNEL_VALUE = 255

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
  "comparisons",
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
const COMPARISONS_KEYS = ["reference", "native"] as const
const COMPARISON_KEYS = [
  "image",
  "incomparable",
  "passed",
  "maxError",
  "failingPixels",
  "failingPixelsSha256",
] as const

/** Blender's test script exits with 1 when a reference test failed, and with 0 when none did. */
const TEST_SCRIPT_EXIT = { PASSED: 0, TESTS_FAILED: 1 } as const

/** What Blender's reference test said about a scene, by the harness's field name. */
const REFERENCE_OUTCOME = {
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

/** One frame against one image, as the comparison that decided the outcome counted it. */
export interface Comparison {
  readonly image: string
  /** Why the frame could not be compared, such as its size. Null if it was compared. */
  readonly incomparable: string | null
  readonly passed: boolean
  /** Pixels over the threshold, of which a passing comparison can have a few. */
  readonly failingPixels: number
  /** In steps of an 8-bit channel. Null if `oiiotool` reported none. */
  readonly largestDifference: number | null
  /** Digest of a line `<x> <y>` for each of them, row by row. */
  readonly failingPixelsSha256: string
}

export interface ComparedFrame {
  readonly image: string
  readonly reference: Comparison
  /** Null for a scene that desktop Blender does not render on this GPU. */
  readonly native: Comparison | null
}

export interface RecordedScene {
  readonly scene: string
  /** Null if the scene rendered no frame. */
  readonly frame: ComparedFrame | null
}

export interface ReadHarnessOptions {
  /** The guest and adapter of the receipt being emitted. */
  readonly wasmSha256: string
  readonly adapter: { readonly vendor: string; readonly architecture: string }
  readonly nativeImages: NativeImages
}

interface InvokedScene {
  readonly scene: string
  readonly wroteFrame: boolean
}

interface Summary {
  readonly invocations: number
  readonly scenes: readonly RecordedScene[]
}

type Frames = CompletionRecord["results"]

function renderedFrame(reference: ReferenceOutcome): boolean {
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

function parseLargestDifference(maxError: unknown, label: string): number | null {
  if (maxError === null) return null
  const valid = typeof maxError === "number" && Number.isFinite(maxError) && maxError >= 0
  assert.ok(valid, `${label} must be a non-negative number or null`)
  return Math.round(maxError * MAX_CHANNEL_VALUE)
}

/**
 * A comparison fails only because of pixels over the threshold, and such a pixel has a difference.
 * Holds for every comparison that was made, in the harness's output and in a receipt.
 */
export function assertMeasurementAgrees(
  measured: Pick<Comparison, "passed" | "failingPixels" | "largestDifference">,
  label: string,
): void {
  const { passed, failingPixels, largestDifference } = measured
  assert.ok(passed || failingPixels > 0, `${label} failed with no failing pixels`)
  const differs = largestDifference !== null && largestDifference > 0
  assert.ok(failingPixels === 0 || differs, `${label} has failing pixels but no largest difference`)
}

function parseComparison(value: unknown, label: string): Comparison {
  const comparison = assertPlainObject(value, label, COMPARISON_KEYS)
  const passed = assertBoolean(comparison.passed, `${label}.passed`)
  const failingPixels = assertCount(comparison.failingPixels, `${label}.failingPixels`)
  const largestDifference = parseLargestDifference(comparison.maxError, `${label}.maxError`)
  const incomparable =
    comparison.incomparable === null
      ? null
      : assertNonEmptyString(comparison.incomparable, `${label}.incomparable`)
  assert.ok(!passed || incomparable === null, `${label} passed without a comparison`)
  if (incomparable === null) {
    assertMeasurementAgrees({ passed, failingPixels, largestDifference }, label)
  }
  return {
    image: assertLowerHex64(comparison.image, `${label}.image`),
    incomparable,
    passed,
    failingPixels,
    largestDifference,
    failingPixelsSha256: assertLowerHex64(
      comparison.failingPixelsSha256,
      `${label}.failingPixelsSha256`,
    ),
  }
}

function parseComparisons(value: unknown, label: string): Omit<ComparedFrame, "image"> {
  const { reference, native } = assertPlainObject(value, label, COMPARISONS_KEYS)
  return {
    reference: parseComparison(reference, `${label}.reference`),
    native: native === null ? null : parseComparison(native, `${label}.native`),
  }
}

/** Join a rendered scene's comparisons with its outcome, its frame and the list of native images. */
function joinFrame(
  outcome: ReferenceOutcome,
  image: string | undefined,
  compared: Omit<ComparedFrame, "image"> | undefined,
  nativeImage: string | undefined,
  label: string,
): ComparedFrame | null {
  const rendered = renderedFrame(outcome)
  assert.ok(rendered === (image !== undefined), `${label} is ${outcome}, unlike its frame`)
  assert.ok(rendered === (compared !== undefined), `${label} is ${outcome}, unlike its comparisons`)
  if (!compared || !image) return null
  const passed = outcome === REFERENCE_OUTCOME.PASSED
  const { reference } = compared
  // Blender's script can pass a frame of another size, so only a real comparison has to agree.
  const agrees = reference.incomparable !== null || reference.passed === passed
  assert.ok(agrees, `${label}.reference disagrees with ${outcome}`)
  const native = compared.native?.image
  assert.ok(native === nativeImage, `${label}.native is not the comparison with the listed image`)
  return { image, ...compared }
}

/** Check the category's totals and return its invocation count. */
function parseHealthyTotals(value: unknown, label: string): number {
  const totals = assertPlainObject(value, label, TOTAL_KEYS)
  const problems = HEALTH_TOTALS.filter((name) => assertCount(totals[name], `${label}.${name}`) > 0)
  assertNone(problems, `${label} did not end cleanly: ${problems}`)
  return assertCount(totals.invocations, `${label}.invocations`)
}

function parseCategory(
  value: unknown,
  label: string,
  frames: Frames,
  nativeImages: NativeImages,
): Summary {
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

  const comparisons = parseRecordOf(entry.comparisons, `${label}.comparisons`, parseComparisons)
  const unknown = Object.keys(comparisons).filter((test) => !outcomes.has(test))
  assertNone(unknown, `${label}.comparisons names scenes with no outcome: ${unknown}`)
  const scenes = tests.map(([test, outcome]) => ({
    scene: `${category}/${test}`,
    frame: joinFrame(
      outcome,
      frames[`opengl/${category}/${test}.png`],
      comparisons[test],
      nativeImages[category]?.[test],
      `${label}.comparisons.${test}`,
    ),
  }))
  return { invocations, scenes }
}

function parseSummary(
  text: string,
  label: string,
  frames: Frames,
  options: ReadHarnessOptions,
): Summary {
  const summary = assertPlainObject(parseStrictJson(text), label, SUMMARY_KEYS)
  const guest = assertLowerHex64(summary.blenderSha256, `${label}.blenderSha256`)
  assert.ok(
    guest === options.wasmSha256,
    `${label} ran guest ${guest} but the receipt says ${options.wasmSha256}`,
  )
  assertSameHardware(summary.adapter, `${label}.adapter`, options)
  const categories = parseArray(summary.categories, `${label}.categories`, (entry, entryLabel) =>
    parseCategory(entry, entryLabel, frames, options.nativeImages),
  )
  return {
    invocations: categories.reduce((sum, { invocations }) => sum + invocations, 0),
    scenes: categories.flatMap(({ scenes }) => scenes),
  }
}

/** Read one accepted folder and return every scene it ran. */
export function readHarnessOutput(
  directory: string,
  record: CompletionRecord,
  options: ReadHarnessOptions,
): readonly RecordedScene[] {
  const telemetryFile = join(directory, TELEMETRY_FILE)
  const summaryFile = join(directory, SUMMARY_FILE)
  const summaryText = readFileSync(summaryFile, "utf8")
  const summary = parseSummary(summaryText, summaryFile, record.results, options)
  const lines = readFileSync(telemetryFile, "utf8").trimEnd().split("\n")
  assert.ok(
    lines.length === summary.invocations,
    `${telemetryFile} has ${lines.length} invocations but the harness counted ${summary.invocations}`,
  )
  const invoked = lines.flatMap((line, index) =>
    parseCleanInvocation(parseStrictJson(line), `${telemetryFile}:${index + 1}`),
  )

  const ran = indexUnique(invoked, (entry) => entry.scene, telemetryFile)
  for (const { scene, frame } of summary.scenes) {
    const invocation = ran.get(scene)
    assert.ok(invocation, `${summaryFile} records "${scene}", which ${telemetryFile} never ran`)
    ran.delete(scene)
    assert.ok(
      invocation.wroteFrame === (frame !== null),
      `${summaryFile} disagrees with ${telemetryFile} on whether "${scene}" rendered a frame`,
    )
  }
  const unrecorded = Array.from(ran.keys())
  assertNone(unrecorded, `${summaryFile} has no outcome for scenes that ran: ${unrecorded}`)
  return summary.scenes
}
