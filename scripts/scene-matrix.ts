/**
 * Scores one Blender scene matrix run into the counts and skipped rows of the
 * `SCENE_MATRIX_SUITE` in a hardware receipt. `hardware-qualification-receipt.ts emit --matrix`
 * is the only caller; the release verifier sees the finished receipt and never this input.
 *
 * Whether a scene passed comes from the harness, never from the document. The facts come from:
 *
 *   summary.json     guest digest, page and worker adapters, every scene's reference and native
 *                    outcome, pixel counts of native failures, exit codes, error totals and
 *                    invocation counts (`scene-harness.ts` reads and checks this file and the next)
 *   telemetry.jsonl  which scenes each invocation ran, which frames it wrote and how it ended
 *   the document     what neither file records: browser, plan, digests, the remaining pixel counts
 *                    and the attributions
 *   the receipt      the identity all of these must match. The harness records an empty adapter
 *                    description, so vendor and architecture are what can be compared.
 *
 * The document is one `waffle-scene-matrix/1` JSON file per profile. Unknown fields are rejected,
 * and paths are relative to the document.
 *
 *   run           { profile, browser: { name, version } }, equal to the receipt being emitted
 *   inventory     { category: { waffle: [scene], native: [scene] } }, the full upstream plan. A
 *                 scene in `waffle` but not in `native` is excluded from native comparison. Its
 *                 digest must equal `sceneInventorySha256` in the family's hardware policy.
 *   harness       [{ directory, telemetrySha256, summarySha256 }], every output directory the
 *                 harness wrote for this run, with both files as written
 *   results       one entry per rendered scene: { scene: "category/name", sceneSha256 (.blend),
 *                 image (the frame's sha256), reference, native }. `reference` and `native` are
 *                 { image, failingPixels }: the baseline's sha256 and the pixels over the
 *                 threshold, of which a passing comparison can have a few. `native` is null for a
 *                 scene the plan excludes.
 *   attributions  [{ run, sceneSha256, skip }], one per scene traced to the known limitation.
 *                 `run` and `sceneSha256` say what the capture was made from. `skip` is the row the
 *                 receipt will carry.
 *
 * The inventory digest is the sha256 of its sorted `waffle category/scene` and
 * `native category/scene` lines. The lists come from Blender's `render_report.blend_list` with the
 * blocklists in `eevee_render_tests.py`: `waffle` with the OpenGL ones, `native` with those of the
 * profile's desktop backend and GPU vendor. To regenerate a digest from an inventory file:
 *
 *   jq -r 'to_entries[] | .key as $category | .value | to_entries[] | .key as $side | .value[]
 *     | "\($side) \($category)/\(.)"' inventory.json | LC_ALL=C sort | sha256sum
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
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
  parseRecordOf,
  readPinnedFile,
  type PinnedFile,
} from "./evidence-parse.ts"
import {
  parseHarnessOutput,
  readHarnessOutput,
  REFERENCE_OUTCOME,
  renderedFrame,
  type RecordedScene,
} from "./scene-harness.ts"

export const SCENE_MATRIX_SCHEMA = "waffle-scene-matrix/1" as const

const MATRIX_KEYS = ["schema", "run", "inventory", "harness", "results", "attributions"] as const
const MATRIX_RUN_KEYS = ["profile", "browser"] as const
const ATTRIBUTED_RUN_KEYS = ["profile", "wasmSha256", "browser", "adapter"] as const
const BROWSER_KEYS = ["name", "version"] as const
export const ADAPTER_IDENTITY_KEYS = ["vendor", "architecture", "description"] as const
const INVENTORY_KEYS = ["waffle", "native"] as const
const RESULT_KEYS = ["scene", "sceneSha256", "image", "reference", "native"] as const
const MEASURED_KEYS = ["image", "failingPixels"] as const
const ATTRIBUTION_KEYS = ["run", "sceneSha256", "skip"] as const
const SKIPPED_KEYS = ["test", "limitation", "image", "native", "reference", "evidence"] as const
const ATTRIBUTED_KEYS = ["image", "passed", "failingPixels", "attributedPixels"] as const
const PINNED_FILE_KEYS = ["file", "sha256"] as const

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

interface MeasuredComparison {
  readonly image: string
  readonly failingPixels: number
}

interface Comparison extends MeasuredComparison {
  readonly passed: boolean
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
  readonly evidence: PinnedFile
}

interface MeasuredScene {
  readonly scene: string
  readonly sceneSha256: string
  readonly image: string
  readonly reference: MeasuredComparison
  readonly native: MeasuredComparison | null
}

/** A measured scene with the outcomes that the harness recorded for it. */
interface SceneResult extends MeasuredScene {
  readonly reference: Comparison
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
  readonly sha256: string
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
  /** Digest of the plan that was scored. */
  readonly inventorySha256: string
  /** One line per failed scene, for the person running `emit`. */
  readonly failures: readonly string[]
}

export interface ScoreSceneMatrixOptions {
  readonly path: string
  /** Identity of the receipt being emitted. */
  readonly run: SceneRun
  /** The policy's digest of the complete plan for this profile. */
  readonly inventorySha256: string
  /** Id of the policy's known limitation when it covers this run, otherwise undefined. */
  readonly limitation: string | undefined
}

export function parseBrowser(value: unknown, label: string): SceneRun["browser"] {
  const browser = assertPlainObject(value, label, BROWSER_KEYS)
  return {
    name: assertNonEmptyString(browser.name, `${label}.name`),
    version: assertNonEmptyString(browser.version, `${label}.version`),
  }
}

/** The caller checks the record's keys, because a receipt also carries the adapter's limits. */
export function parseAdapterIdentity(
  adapter: Readonly<Record<string, unknown>>,
  label: string,
): SceneRun["adapter"] {
  return {
    vendor: assertNonEmptyString(adapter.vendor, `${label}.vendor`),
    architecture: assertNonEmptyString(adapter.architecture, `${label}.architecture`),
    description: assertNonEmptyString(adapter.description, `${label}.description`),
  }
}

function parseAttributedRun(value: unknown, label: string): SceneRun {
  const run = assertPlainObject(value, label, ATTRIBUTED_RUN_KEYS)
  const adapter = assertPlainObject(run.adapter, `${label}.adapter`, ADAPTER_IDENTITY_KEYS)
  return {
    profile: assertNonEmptyString(run.profile, `${label}.profile`),
    wasmSha256: assertLowerHex64(run.wasmSha256, `${label}.wasmSha256`),
    browser: parseBrowser(run.browser, `${label}.browser`),
    adapter: parseAdapterIdentity(adapter, `${label}.adapter`),
  }
}

function parseMeasuredFields(
  comparison: Readonly<Record<string, unknown>>,
  label: string,
): MeasuredComparison {
  return {
    image: assertLowerHex64(comparison.image, `${label}.image`),
    failingPixels: assertCount(comparison.failingPixels, `${label}.failingPixels`),
  }
}

function parseMeasuredComparison(value: unknown, label: string): MeasuredComparison {
  return parseMeasuredFields(assertPlainObject(value, label, MEASURED_KEYS), label)
}

/** Joins a measurement with its outcome. A failure with no failing pixels is a broken record. */
function withOutcome(measured: MeasuredComparison, passed: boolean, label: string): Comparison {
  assert.ok(passed || measured.failingPixels > 0, `${label} failed with no failing pixels`)
  return { ...measured, passed }
}

function parseAttributedComparison(value: unknown, label: string): AttributedComparison {
  const comparison = assertPlainObject(value, label, ATTRIBUTED_KEYS)
  const measured = parseMeasuredFields(comparison, label)
  return {
    ...withOutcome(measured, assertBoolean(comparison.passed, `${label}.passed`), label),
    attributedPixels: assertCount(comparison.attributedPixels, `${label}.attributedPixels`),
  }
}

function parsePinnedFile(value: unknown, label: string): PinnedFile {
  const pinned = assertPlainObject(value, label, PINNED_FILE_KEYS)
  return {
    file: assertContainedPath(pinned.file, `${label}.file`),
    sha256: assertLowerHex64(pinned.sha256, `${label}.sha256`),
  }
}

function parseSkippedTest(value: unknown, label: string): SkippedTest {
  const skip = assertPlainObject(value, label, SKIPPED_KEYS)
  return {
    test: assertNonEmptyString(skip.test, `${label}.test`),
    limitation: assertNonEmptyString(skip.limitation, `${label}.limitation`),
    image: assertLowerHex64(skip.image, `${label}.image`),
    native: parseAttributedComparison(skip.native, `${label}.native`),
    reference: parseAttributedComparison(skip.reference, `${label}.reference`),
    evidence: parsePinnedFile(skip.evidence, `${label}.evidence`),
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

/** Parse the plan and hold it to the policy's digest, so a partial run cannot stand in for it. */
function parseInventory(value: unknown, label: string, expectedSha256: string): PlannedScenes {
  const categories = parseRecordOf(value, label, (entry, entryLabel) => {
    const { waffle, native } = assertPlainObject(entry, entryLabel, INVENTORY_KEYS)
    return {
      waffle: parseArray(waffle, `${entryLabel}.waffle`, assertNonEmptyString),
      native: parseArray(native, `${entryLabel}.native`, assertNonEmptyString),
    }
  })
  const keysOf = (side: (typeof INVENTORY_KEYS)[number]) =>
    Object.entries(categories).flatMap(([category, scenes]) =>
      scenes[side].map((scene) => `${category}/${scene}`),
    )
  const waffle = keysOf("waffle")
  const native = keysOf("native")
  const lines = waffle
    .map((scene) => `waffle ${scene}\n`)
    .concat(native.map((scene) => `native ${scene}\n`))
  const sha256 = createHash("sha256").update(lines.toSorted().join("")).digest("hex")
  assert.ok(
    sha256 === expectedSha256,
    `${label} is not the full plan in the hardware policy: its digest is ${sha256}, expected ${expectedSha256}`,
  )
  return { all: new Set(waffle), native: new Set(native), sha256 }
}

function parseResult(value: unknown, label: string): MeasuredScene {
  const result = assertPlainObject(value, label, RESULT_KEYS)
  const { native } = result
  return {
    scene: assertNonEmptyString(result.scene, `${label}.scene`),
    sceneSha256: assertLowerHex64(result.sceneSha256, `${label}.sceneSha256`),
    image: assertLowerHex64(result.image, `${label}.image`),
    reference: parseMeasuredComparison(result.reference, `${label}.reference`),
    native: native === null ? null : parseMeasuredComparison(native, `${label}.native`),
  }
}

function parseAttribution(value: unknown, label: string): Attribution {
  const attribution = assertPlainObject(value, label, ATTRIBUTION_KEYS)
  return {
    run: parseAttributedRun(attribution.run, `${label}.run`),
    sceneSha256: assertLowerHex64(attribution.sceneSha256, `${label}.sceneSha256`),
    skip: parseSkippedTest(attribution.skip, `${label}.skip`),
  }
}

function assertSameScenes(
  planned: ReadonlySet<string>,
  seen: ReadonlySet<string>,
  label: string,
): void {
  const missing = Array.from(planned).filter((scene) => !seen.has(scene))
  assertNone(missing, `${label} are missing planned scenes: ${missing}`)
  const unplanned = Array.from(seen).filter((scene) => !planned.has(scene))
  assertNone(unplanned, `${label} contain unplanned scenes: ${unplanned}`)
}

function joinNative(
  measured: MeasuredScene,
  recorded: RecordedScene,
  planned: PlannedScenes,
): Comparison | null {
  const { scene, native } = measured
  if (!planned.native.has(scene)) {
    assert.ok(!native, `"${scene}" has a native score but the inventory excludes it`)
    return null
  }
  assert.ok(native, `"${scene}" is eligible for native comparison but has no native score`)
  const pixels = recorded.nativeFailingPixels
  assert.ok(
    pixels === null || pixels === native.failingPixels,
    `"${scene}" has ${native.failingPixels} native failing pixels but the harness recorded ${pixels}`,
  )
  return withOutcome(native, pixels === null, `"${scene}" native`)
}

/** Joins a scene's measurements with its recorded outcomes. Null when it rendered no frame. */
function joinResult(
  recorded: RecordedScene,
  measured: MeasuredScene | undefined,
  planned: PlannedScenes,
): SceneResult | null {
  const { scene, reference } = recorded
  if (!renderedFrame(reference)) {
    assert.ok(!measured, `"${scene}" has a result but the harness recorded ${reference}`)
    return null
  }
  assert.ok(measured, `"${scene}" rendered a frame that has no result`)
  const passed = reference === REFERENCE_OUTCOME.PASSED
  return {
    ...measured,
    reference: withOutcome(measured.reference, passed, `"${scene}" reference`),
    native: joinNative(measured, recorded, planned),
  }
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
  result: SceneResult & { readonly native: Comparison },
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

function failed(reason: string): SceneOutcome {
  return { kind: SCENE_OUTCOME.FAILED, reason }
}

/** Scores one scene. `attributions` loses the record it consumes, so leftovers are detectable. */
function scoreScene(
  result: SceneResult | null,
  attributions: Map<string, Attribution>,
  options: ScoreSceneMatrixOptions,
): SceneOutcome {
  if (!result) return failed("rendered no frame")
  const { reference, native } = result
  if (reference.passed && (native === null || native.passed)) return { kind: SCENE_OUTCOME.PASSED }
  if (!native) return failed("differs from the reference and has no native comparison")
  if (!options.limitation) return failed("differs")
  const attribution = attributions.get(result.scene)
  if (!attribution) return failed("differs with no attribution")
  attributions.delete(result.scene)
  const mismatches = attributionMismatches(attribution, { ...result, native }, options)
  if (mismatches.length > 0) return failed(`attribution does not match: ${mismatches.join(", ")}`)
  readPinnedFile(attribution.skip.evidence, options.path)
  return { kind: SCENE_OUTCOME.SKIPPED, skip: attribution.skip }
}

/** Derive the suite's counts from the raw run. Throws when the run cannot be scored at all. */
export function scoreSceneMatrix(options: ScoreSceneMatrixOptions): SceneMatrixScore {
  const label = options.path
  const text = readFileSync(options.path, "utf8")
  const matrix = assertPlainObject(parseStrictJson(text), label, MATRIX_KEYS)
  assert.equal(matrix.schema, SCENE_MATRIX_SCHEMA, `${label}.schema mismatch`)
  const run = assertPlainObject(matrix.run, `${label}.run`, MATRIX_RUN_KEYS)
  const { profile, browser, wasmSha256, adapter } = options.run
  assert.ok(
    run.profile === profile &&
      isDeepStrictEqual(parseBrowser(run.browser, `${label}.run.browser`), browser),
    `${label}.run is not the run this receipt describes`,
  )
  const planned = parseInventory(matrix.inventory, `${label}.inventory`, options.inventorySha256)

  const outputs = parseArray(matrix.harness, `${label}.harness`, parseHarnessOutput)
  const harness = { matrixPath: options.path, wasmSha256, adapter, nativeScenes: planned.native }
  const outcomes = outputs.flatMap((output) => readHarnessOutput(output, harness))
  const recorded = indexUnique(outcomes, (entry) => entry.scene, `${label}.harness`)
  assertSameScenes(planned.all, new Set(recorded.keys()), `${label}.harness outcomes`)

  const parsedResults = parseArray(matrix.results, `${label}.results`, parseResult)
  const results = indexUnique(parsedResults, (result) => result.scene, `${label}.results`)
  const unplanned = Array.from(results.keys()).filter((scene) => !planned.all.has(scene))
  assertNone(unplanned, `${label}.results contain unplanned scenes: ${unplanned}`)

  const parsedAttributions = parseArray(
    matrix.attributions,
    `${label}.attributions`,
    parseAttribution,
  )
  const attributions = indexUnique(
    parsedAttributions,
    (entry) => entry.skip.test,
    `${label}.attributions`,
  )

  let passed = 0
  const skipped: SkippedTest[] = []
  const failures: string[] = []
  for (const [scene, entry] of recorded) {
    const result = joinResult(entry, results.get(scene), planned)
    const outcome = scoreScene(result, attributions, options)
    if (outcome.kind === SCENE_OUTCOME.PASSED) passed += 1
    if (outcome.kind === SCENE_OUTCOME.SKIPPED) skipped.push(outcome.skip)
    if (outcome.kind === SCENE_OUTCOME.FAILED) failures.push(`${scene}: ${outcome.reason}`)
  }
  const unused = Array.from(attributions.keys())
  assertNone(unused, `${label}.attributions are unused: ${unused}`)
  return {
    planned: planned.all.size,
    passed,
    failed: failures.length,
    skipped,
    inventorySha256: planned.sha256,
    failures,
  }
}
