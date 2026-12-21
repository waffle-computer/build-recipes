/**
 * Scores one Blender scene matrix run into the counts and skipped rows of the
 * `SCENE_MATRIX_SUITE` in a hardware receipt. `hardware-qualification-receipt.ts emit --matrix`
 * is the only caller; the release verifier sees the finished receipt and never this input.
 *
 * Input, one `waffle-scene-matrix/1` JSON document per profile. Unknown fields are rejected.
 *
 *   run           profile, wasmSha256 (public wasm), browser { name, version } and adapter
 *                 { vendor, architecture, description }, equal to the receipt being emitted
 *   inventory     { category: { waffle: [scene], native: [scene] } }, the planned scenes. A scene
 *                 in `waffle` but not in `native` is excluded from native comparison.
 *   invocations   every line of the harness's telemetry.jsonl unedited, including probes that
 *                 name no scene
 *   results       one entry per planned scene: { scene: "category/name", sceneSha256 (.blend),
 *                 image, reference, native }. `image` is the frame's sha256, or null when nothing
 *                 rendered. `reference` and `native` are { image, passed, failingPixels }, or null
 *                 when that comparison did not run. `failingPixels` counts the pixels over the
 *                 threshold; a comparison can pass with a few of them.
 *   attributions  [{ run, sceneSha256, skip }], one per scene traced to the known limitation.
 *                 `run` and `sceneSha256` say what the capture was made from. `skip` is the row the
 *                 receipt will carry. `skip.evidence.file` is relative to this document.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, isAbsolute, normalize, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  parseStrictJson,
} from "../tools/json-strict.ts"

export const SCENE_MATRIX_SCHEMA = "waffle-scene-matrix/1" as const

const MATRIX_KEYS = [
  "schema",
  "run",
  "inventory",
  "invocations",
  "results",
  "attributions",
] as const
const RUN_KEYS = ["profile", "wasmSha256", "browser", "adapter"] as const
const RUN_BROWSER_KEYS = ["name", "version"] as const
const RUN_ADAPTER_KEYS = ["vendor", "architecture", "description"] as const
const INVENTORY_KEYS = ["waffle", "native"] as const
/** The last three are timing, console noise and paths. They do not affect the score. */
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
  "wallMs",
  "consoleErrorCount",
  "outputFiles",
] as const
const RESULT_KEYS = ["scene", "sceneSha256", "image", "reference", "native"] as const
const COMPARISON_KEYS = ["image", "passed", "failingPixels"] as const
const ATTRIBUTION_KEYS = ["run", "sceneSha256", "skip"] as const
const SKIPPED_KEYS = ["test", "limitation", "image", "native", "reference", "evidence"] as const
const ATTRIBUTED_KEYS = ["image", "passed", "failingPixels", "attributedPixels"] as const
const EVIDENCE_KEYS = ["file", "sha256"] as const
const BLEND_SUFFIX = ".blend"
const PARENT_DIRECTORY = ".."

export interface SceneRun {
  readonly profile: string
  readonly wasmSha256: string
  readonly browser: { readonly name: string; readonly version: string }
  readonly adapter: {
    readonly vendor: string
    readonly architecture: string
    readonly description: string
  }
}

interface Comparison {
  readonly image: string
  readonly passed: boolean
  readonly failingPixels: number
}

interface AttributedComparison extends Comparison {
  readonly attributedPixels: number
}

/** One failing test that a receipt lists as skipped, with the evidence for the attribution. */
export interface SkippedTest {
  readonly test: string
  readonly limitation: string
  readonly image: string
  readonly native: AttributedComparison
  readonly reference: AttributedComparison
  readonly evidence: { readonly file: string; readonly sha256: string }
}

interface SceneResult {
  readonly scene: string
  readonly sceneSha256: string
  readonly image: string | null
  readonly reference: Comparison | null
  readonly native: Comparison | null
}

interface Attribution {
  readonly run: SceneRun
  readonly sceneSha256: string
  readonly skip: SkippedTest
}

interface PlannedScenes {
  readonly all: ReadonlySet<string>
  readonly native: ReadonlySet<string>
}

const SCENE_OUTCOME = { PASSED: "passed", SKIPPED: "skipped", FAILED: "failed" } as const
type SceneOutcome =
  | { readonly kind: typeof SCENE_OUTCOME.PASSED }
  | { readonly kind: typeof SCENE_OUTCOME.SKIPPED; readonly skip: SkippedTest }
  | { readonly kind: typeof SCENE_OUTCOME.FAILED; readonly reason: string }

export interface SceneMatrixScore {
  readonly planned: number
  readonly passed: number
  readonly failed: number
  readonly skipped: readonly SkippedTest[]
  /** One line per failed scene, for the person running `emit`. */
  readonly failures: readonly string[]
}

export interface ScoreSceneMatrixOptions {
  readonly path: string
  /** Identity of the receipt being emitted. */
  readonly run: SceneRun
  /** Id of the policy's known limitation when it covers this run, otherwise undefined. */
  readonly limitation: string | undefined
}

export function assertCount(value: unknown, label: string): number {
  assert.ok(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    `${label} must be a non-negative safe integer`,
  )
  return value
}

export function assertBoolean(value: unknown, label: string): boolean {
  assert.ok(typeof value === "boolean", `${label} must be a boolean`)
  return value
}

function assertNone(found: readonly string[], message: string): void {
  assert.ok(found.length === 0, message)
}

function parseArray<T>(
  value: unknown,
  label: string,
  parseEntry: (entry: unknown, entryLabel: string) => T,
): readonly T[] {
  assert.ok(Array.isArray(value), `${label} must be an array`)
  return value.map((entry, index) => parseEntry(entry, `${label}[${index}]`))
}

function indexUnique<T>(
  entries: readonly T[],
  keyOf: (entry: T) => string,
  label: string,
): ReadonlyMap<string, T> {
  const byKey = new Map<string, T>()
  for (const entry of entries) {
    const key = keyOf(entry)
    assert.ok(!byKey.has(key), `${label} contains duplicate scene "${key}"`)
    byKey.set(key, entry)
  }
  return byKey
}

function parseRun(value: unknown, label: string): SceneRun {
  const run = assertPlainObject(value, label, RUN_KEYS)
  const browser = assertPlainObject(run.browser, `${label}.browser`, RUN_BROWSER_KEYS)
  const adapter = assertPlainObject(run.adapter, `${label}.adapter`, RUN_ADAPTER_KEYS)
  return {
    profile: assertNonEmptyString(run.profile, `${label}.profile`),
    wasmSha256: assertLowerHex64(run.wasmSha256, `${label}.wasmSha256`),
    browser: {
      name: assertNonEmptyString(browser.name, `${label}.browser.name`),
      version: assertNonEmptyString(browser.version, `${label}.browser.version`),
    },
    adapter: {
      vendor: assertNonEmptyString(adapter.vendor, `${label}.adapter.vendor`),
      architecture: assertNonEmptyString(adapter.architecture, `${label}.adapter.architecture`),
      description: assertNonEmptyString(adapter.description, `${label}.adapter.description`),
    },
  }
}

function parseComparisonFields(
  comparison: Readonly<Record<string, unknown>>,
  label: string,
): Comparison {
  const passed = assertBoolean(comparison.passed, `${label}.passed`)
  const failingPixels = assertCount(comparison.failingPixels, `${label}.failingPixels`)
  assert.ok(passed || failingPixels > 0, `${label} failed with no failing pixels`)
  return { image: assertLowerHex64(comparison.image, `${label}.image`), passed, failingPixels }
}

function parseComparison(value: unknown, label: string): Comparison | null {
  if (value === null) return null
  return parseComparisonFields(assertPlainObject(value, label, COMPARISON_KEYS), label)
}

function parseAttributedComparison(value: unknown, label: string): AttributedComparison {
  const comparison = assertPlainObject(value, label, ATTRIBUTED_KEYS)
  return {
    ...parseComparisonFields(comparison, label),
    attributedPixels: assertCount(comparison.attributedPixels, `${label}.attributedPixels`),
  }
}

function parseEvidenceFile(value: unknown, label: string): string {
  const file = assertNonEmptyString(value, label)
  const contained =
    !isAbsolute(file) && normalize(file) === file && !file.startsWith(PARENT_DIRECTORY)
  assert.ok(contained, `${label} must be a plain relative path, got "${file}"`)
  return file
}

function parseSkippedTest(value: unknown, label: string): SkippedTest {
  const skip = assertPlainObject(value, label, SKIPPED_KEYS)
  const evidence = assertPlainObject(skip.evidence, `${label}.evidence`, EVIDENCE_KEYS)
  return {
    test: assertNonEmptyString(skip.test, `${label}.test`),
    limitation: assertNonEmptyString(skip.limitation, `${label}.limitation`),
    image: assertLowerHex64(skip.image, `${label}.image`),
    native: parseAttributedComparison(skip.native, `${label}.native`),
    reference: parseAttributedComparison(skip.reference, `${label}.reference`),
    evidence: {
      file: parseEvidenceFile(evidence.file, `${label}.evidence.file`),
      sha256: assertLowerHex64(evidence.sha256, `${label}.evidence.sha256`),
    },
  }
}

function isFullyAttributed(skip: SkippedTest): boolean {
  return [skip.native, skip.reference].every((side) => side.attributedPixels === side.failingPixels)
}

/** Parse a receipt's skipped rows: unique tests, a real failure in each, no pixel left over. */
export function parseSkippedTests(value: unknown, label: string): readonly SkippedTest[] {
  const skipped = parseArray(value, label, parseSkippedTest)
  indexUnique(skipped, (skip) => skip.test, label)
  for (const skip of skipped) {
    assert.ok(
      !skip.native.passed || !skip.reference.passed,
      `${label} skips "${skip.test}", which failed no comparison`,
    )
    assert.ok(
      isFullyAttributed(skip),
      `${label} skips "${skip.test}" with failing pixels that are not attributed`,
    )
  }
  return skipped
}

function sceneKeys(category: string, value: unknown, label: string): readonly string[] {
  return parseArray(value, label, assertNonEmptyString).map((scene) => `${category}/${scene}`)
}

function parseInventory(value: unknown, label: string): PlannedScenes {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `${label} must be a JSON object`,
  )
  const all: string[] = []
  const native: string[] = []
  for (const [category, entry] of Object.entries(value)) {
    const scenes = assertPlainObject(entry, `${label}.${category}`, INVENTORY_KEYS)
    all.push(...sceneKeys(category, scenes.waffle, `${label}.${category}.waffle`))
    native.push(...sceneKeys(category, scenes.native, `${label}.${category}.native`))
  }
  const planned = indexUnique(all, (scene) => scene, `${label} waffle list`)
  const eligible = indexUnique(native, (scene) => scene, `${label} native list`)
  const unknown = native.filter((scene) => !planned.has(scene))
  assertNone(unknown, `${label} plans native comparisons for unplanned scenes`)
  assert.ok(planned.size > 0, `${label} plans no scenes`)
  return { all: new Set(planned.keys()), native: new Set(eligible.keys()) }
}

function invocationProblems(
  invocation: Readonly<Record<string, unknown>>,
  label: string,
): readonly string[] {
  assert.ok(Number.isSafeInteger(invocation.exitCode), `${label}.exitCode must be an integer`)
  const problems: readonly (readonly [string, boolean])[] = [
    ["non-zero exit", invocation.exitCode !== 0],
    ["timeout", assertBoolean(invocation.timedOut, `${label}.timedOut`)],
    ["crash", assertBoolean(invocation.crashed, `${label}.crashed`)],
    ["WebGPU errors", assertCount(invocation.webgpuErrors, `${label}.webgpuErrors`) > 0],
    ["failed bindings", assertCount(invocation.bindFailed, `${label}.bindFailed`) > 0],
    ["declined draws", assertCount(invocation.drawDeclined, `${label}.drawDeclined`) > 0],
    ["page errors", assertCount(invocation.pageErrorCount, `${label}.pageErrorCount`) > 0],
  ]
  return problems.filter(([, present]) => present).map(([problem]) => problem)
}

/** Returns the scenes one invocation ran. A probe has no category and runs none. */
function parseCleanInvocation(value: unknown, label: string): readonly string[] {
  const invocation = assertPlainObject(value, label, INVOCATION_KEYS)
  const blends = parseArray(invocation.blends, `${label}.blends`, assertNonEmptyString)
  const subject = blends.length > 0 ? `${String(invocation.category)}: ${blends}` : "probe"
  const problems = invocationProblems(invocation, label)
  assertNone(problems, `${label} (${subject}) did not end cleanly: ${problems}`)
  if (blends.length === 0) return []
  const category = assertNonEmptyString(invocation.category, `${label}.category`)
  return blends.map((blend) => {
    assert.ok(blend.endsWith(BLEND_SUFFIX), `${label} names "${blend}", which is not a .blend file`)
    return `${category}/${blend.slice(0, -BLEND_SUFFIX.length)}`
  })
}

function parseResult(value: unknown, label: string): SceneResult {
  const result = assertPlainObject(value, label, RESULT_KEYS)
  return {
    scene: assertNonEmptyString(result.scene, `${label}.scene`),
    sceneSha256: assertLowerHex64(result.sceneSha256, `${label}.sceneSha256`),
    image: result.image === null ? null : assertLowerHex64(result.image, `${label}.image`),
    reference: parseComparison(result.reference, `${label}.reference`),
    native: parseComparison(result.native, `${label}.native`),
  }
}

function parseAttribution(value: unknown, label: string): Attribution {
  const attribution = assertPlainObject(value, label, ATTRIBUTION_KEYS)
  return {
    run: parseRun(attribution.run, `${label}.run`),
    sceneSha256: assertLowerHex64(attribution.sceneSha256, `${label}.sceneSha256`),
    skip: parseSkippedTest(attribution.skip, `${label}.skip`),
  }
}

function assertSameScenes(
  planned: ReadonlySet<string>,
  actual: Iterable<string>,
  label: string,
): void {
  const seen = new Set(actual)
  const missing = Array.from(planned).filter((scene) => !seen.has(scene))
  assertNone(missing, `${label} are missing planned scenes: ${missing}`)
  const unplanned = Array.from(seen).filter((scene) => !planned.has(scene))
  assertNone(unplanned, `${label} contain unplanned scenes: ${unplanned}`)
}

/** A lost score must stop the receipt instead of leaving a scene to pass on the other one. */
function assertScoresComplete(result: SceneResult, planned: PlannedScenes): void {
  const { scene } = result
  if (result.image === null) {
    assert.ok(!result.reference && !result.native, `"${scene}" has a score but no rendered frame`)
    return
  }
  assert.ok(result.reference, `"${scene}" rendered without a reference score`)
  if (planned.native.has(scene)) {
    assert.ok(result.native, `"${scene}" is eligible for native comparison but has no native score`)
    return
  }
  assert.ok(!result.native, `"${scene}" has a native score but the inventory excludes it`)
}

function sameComparison(attributed: Comparison, scored: Comparison): boolean {
  return (
    attributed.image === scored.image &&
    attributed.passed === scored.passed &&
    attributed.failingPixels === scored.failingPixels
  )
}

/** Every way this attribution fails to describe the scored scene. Empty means it matches. */
function attributionMismatches(
  attribution: Attribution,
  result: SceneResult & { readonly reference: Comparison; readonly native: Comparison },
  options: ScoreSceneMatrixOptions,
): readonly string[] {
  const { skip } = attribution
  const checks: readonly (readonly [string, boolean])[] = [
    ["limitation", skip.limitation === options.limitation],
    ["run", isDeepStrictEqual(attribution.run, options.run)],
    ["scene file", attribution.sceneSha256 === result.sceneSha256],
    ["scored image", skip.image === result.image],
    ["native comparison", sameComparison(skip.native, result.native)],
    ["reference comparison", sameComparison(skip.reference, result.reference)],
    ["pixel coverage", isFullyAttributed(skip)],
  ]
  return checks.filter(([, matches]) => !matches).map(([check]) => check)
}

function assertEvidenceArchive(skip: SkippedTest, matrixPath: string): void {
  const bytes = readFileSync(resolve(dirname(matrixPath), skip.evidence.file))
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  assert.equal(sha256, skip.evidence.sha256, `Evidence for "${skip.test}" has a different digest`)
}

function failed(reason: string): SceneOutcome {
  return { kind: SCENE_OUTCOME.FAILED, reason }
}

/** Scores one scene. `attributions` loses the record it consumes, so leftovers are detectable. */
function scoreScene(
  result: SceneResult,
  attributions: Map<string, Attribution>,
  options: ScoreSceneMatrixOptions,
): SceneOutcome {
  const { reference, native } = result
  if (!reference) return failed("rendered no frame")
  if (reference.passed && (native === null || native.passed)) return { kind: SCENE_OUTCOME.PASSED }
  if (!native) return failed("differs from the reference and has no native comparison")
  if (!options.limitation) return failed("differs")
  const attribution = attributions.get(result.scene)
  if (!attribution) return failed("differs with no attribution")
  attributions.delete(result.scene)
  const mismatches = attributionMismatches(attribution, { ...result, reference, native }, options)
  if (mismatches.length > 0) return failed(`attribution does not match: ${mismatches.join(", ")}`)
  assertEvidenceArchive(attribution.skip, options.path)
  return { kind: SCENE_OUTCOME.SKIPPED, skip: attribution.skip }
}

/** Derive the suite's counts from the raw run. Throws when the run cannot be scored at all. */
export function scoreSceneMatrix(options: ScoreSceneMatrixOptions): SceneMatrixScore {
  const label = options.path
  const text = readFileSync(options.path, "utf8")
  const matrix = assertPlainObject(parseStrictJson(text), label, MATRIX_KEYS)
  assert.equal(matrix.schema, SCENE_MATRIX_SCHEMA, `${label}.schema mismatch`)
  assert.deepEqual(
    parseRun(matrix.run, `${label}.run`),
    options.run,
    `${label}.run is not the run this receipt describes`,
  )
  const planned = parseInventory(matrix.inventory, `${label}.inventory`)

  const invoked = parseArray(matrix.invocations, `${label}.invocations`, parseCleanInvocation)
  const ran = indexUnique(invoked.flat(), (scene) => scene, `${label}.invocations`)
  assertSameScenes(planned.all, ran.keys(), `${label}.invocations`)

  const parsedResults = parseArray(matrix.results, `${label}.results`, parseResult)
  const results = indexUnique(parsedResults, (result) => result.scene, `${label}.results`)
  assertSameScenes(planned.all, results.keys(), `${label}.results`)
  for (const result of results.values()) assertScoresComplete(result, planned)

  const parsedAttributions = parseArray(
    matrix.attributions,
    `${label}.attributions`,
    parseAttribution,
  )
  const attributions = new Map(
    indexUnique(parsedAttributions, (entry) => entry.skip.test, `${label}.attributions`),
  )

  let passed = 0
  const skipped: SkippedTest[] = []
  const failures: string[] = []
  for (const [scene, result] of results) {
    const outcome = scoreScene(result, attributions, options)
    if (outcome.kind === SCENE_OUTCOME.PASSED) passed += 1
    if (outcome.kind === SCENE_OUTCOME.SKIPPED) skipped.push(outcome.skip)
    if (outcome.kind === SCENE_OUTCOME.FAILED) failures.push(`${scene}: ${outcome.reason}`)
  }
  const unused = Array.from(attributions.keys())
  assertNone(unused, `${label}.attributions are unused: ${unused}`)
  return { planned: planned.all.size, passed, failed: failures.length, skipped, failures }
}
