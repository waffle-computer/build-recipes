/**
 * Scores one Blender scene matrix run into the counts and skipped rows of the
 * `SCENE_MATRIX_SUITE` in a hardware receipt. `hardware-qualification-receipt.ts emit` is the only
 * caller; the release verifier sees the finished receipt and never this input.
 *
 *   emit --input receipt.json --attribution large-tex.json results/scene-*
 *
 * Every outcome, digest and pixel count comes from the folders of `run-scenes.py`. They must form a
 * complete set for `checkSceneMatrix`, only the ones it accepts are scored, and they must come from
 * the guest, adapter and browser that the receipt names. The scenes that ran and the listed native
 * images make up the plan, whose digest must equal `sceneInventorySha256` in the family's hardware
 * policy. It is the sha256 of the sorted lines `waffle <category>/<scene>` for every scene and
 * `native <category>/<scene>` for those with a native image.
 *
 * An attribution is one `waffle-scene-attribution/1` JSON file per scene traced to the known
 * limitation. Unknown fields are rejected, and the receipt pins the file by its sha256:
 *
 *   limitation         id of the limitation in the hardware policy
 *   test               category/scene
 *   run                { profile, wasmSha256, browser, adapter } that the capture was made from
 *   image              sha256 of the frame
 *   reference, native  { image, pixels }: the sha256 of the image it was compared with, and [x, y]
 *                      of every pixel traced to the limitation
 *
 * A scene is skipped only if these are exactly the pixels that failed in both comparisons.
 *
 * A limitation that names a scene takes no attribution. That scene becomes a known failure if it is
 * no worse than the policy recorded. If it passes, scoring stops until the entry is deleted.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  checkSceneMatrix,
  readNativeImages,
  type NativeImages,
} from "../packages/blender/tests/scenes/check-scenes.ts";
import {
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  parseStrictJson,
} from "../tools/json-strict.ts";
import {
  assertBoolean,
  assertCount,
  assertNone,
  indexUnique,
  parseArray,
} from "./evidence-parse.ts";
import {
  describeKnownFailure,
  findRegressions,
  type ComparedScene,
  type KnownFailure,
} from "./known-scene-failure.ts";
import type { KnownLimitation } from "./qualification-policy.ts";
import {
  readHarnessOutput,
  type ComparedFrame,
  type Comparison,
  type RecordedScene,
} from "./scene-harness.ts";

export const SCENE_ATTRIBUTION_SCHEMA = "waffle-scene-attribution/1" as const;

const ATTRIBUTION_KEYS = [
  "schema",
  "limitation",
  "test",
  "run",
  "image",
  "reference",
  "native",
] as const;
const ATTRIBUTED_PIXELS_KEYS = ["image", "pixels"] as const;
const ATTRIBUTED_RUN_KEYS = ["profile", "wasmSha256", "browser", "adapter"] as const;
const BROWSER_KEYS = ["name", "version"] as const;
export const ADAPTER_IDENTITY_KEYS = ["vendor", "architecture", "description"] as const;
const SKIPPED_KEYS = ["test", "limitation", "image", "native", "reference", "evidence"] as const;
const ATTRIBUTED_KEYS = ["image", "passed", "failingPixels", "attributedPixels"] as const;
const EVIDENCE_KEYS = ["file", "sha256"] as const;

export interface SceneRun {
  readonly profile: string;
  readonly wasmSha256: string;
  readonly browser: { readonly name: string; readonly version: string };
  readonly adapter: {
    readonly vendor: string;
    readonly architecture: string;
    readonly description: string;
  };
}

/** The file an attribution was read from, by name and digest. */
interface Evidence {
  readonly file: string;
  readonly sha256: string;
}

interface AttributedComparison {
  readonly image: string;
  readonly passed: boolean;
  readonly failingPixels: number;
  readonly attributedPixels: number;
}

/** One failing test that a receipt lists as skipped, with the evidence for the attribution. */
export interface SkippedTest {
  readonly test: string;
  readonly limitation: string;
  readonly image: string;
  readonly native: AttributedComparison;
  readonly reference: AttributedComparison;
  readonly evidence: Evidence;
}

interface AttributedPixels {
  readonly image: string;
  readonly count: number;
  /** In the form of `Comparison.failingPixelsSha256`. */
  readonly sha256: string;
}

interface Attribution {
  readonly limitation: string;
  readonly test: string;
  readonly run: SceneRun;
  readonly image: string;
  readonly reference: AttributedPixels;
  readonly native: AttributedPixels;
  readonly evidence: Evidence;
}

const SCENE_OUTCOME = {
  PASSED: "passed",
  SKIPPED: "skipped",
  KNOWN_FAILURE: "known-failure",
  FAILED: "failed",
} as const;
type SceneOutcome =
  | { readonly kind: typeof SCENE_OUTCOME.PASSED }
  | { readonly kind: typeof SCENE_OUTCOME.SKIPPED; readonly skip: SkippedTest }
  | { readonly kind: typeof SCENE_OUTCOME.KNOWN_FAILURE; readonly failure: KnownFailure }
  | { readonly kind: typeof SCENE_OUTCOME.FAILED; readonly reason: string };

export interface SceneMatrixScore {
  readonly planned: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: readonly SkippedTest[];
  readonly knownFailures: readonly KnownFailure[];
  /** Digest of the plan that was scored. */
  readonly inventorySha256: string;
  /** One line per failed scene, for the person running `emit`. */
  readonly failures: readonly string[];
}

export interface ScoreSceneMatrixOptions {
  /** Every output folder of `run-scenes.py` for this run, unfinished ones included. */
  readonly folders: readonly string[];
  /** One evidence file per scene traced to a known limitation. */
  readonly attributions: readonly string[];
  /** Identity of the receipt being emitted. */
  readonly run: SceneRun;
  /** The policy's digest of the complete plan for this profile. */
  readonly inventorySha256: string;
  /** The policy's known limitations that cover this run. */
  readonly limitations: readonly KnownLimitation[];
}

export function parseBrowser(value: unknown, label: string): SceneRun["browser"] {
  const browser = assertPlainObject(value, label, BROWSER_KEYS);
  return {
    name: assertNonEmptyString(browser.name, `${label}.name`),
    version: assertNonEmptyString(browser.version, `${label}.version`),
  };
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
  };
}

function parseAttributedRun(value: unknown, label: string): SceneRun {
  const run = assertPlainObject(value, label, ATTRIBUTED_RUN_KEYS);
  const adapter = assertPlainObject(run.adapter, `${label}.adapter`, ADAPTER_IDENTITY_KEYS);
  return {
    profile: assertNonEmptyString(run.profile, `${label}.profile`),
    wasmSha256: assertLowerHex64(run.wasmSha256, `${label}.wasmSha256`),
    browser: parseBrowser(run.browser, `${label}.browser`),
    adapter: parseAdapterIdentity(adapter, `${label}.adapter`),
  };
}

function parseAttributedComparison(value: unknown, label: string): AttributedComparison {
  const comparison = assertPlainObject(value, label, ATTRIBUTED_KEYS);
  const passed = assertBoolean(comparison.passed, `${label}.passed`);
  const failingPixels = assertCount(comparison.failingPixels, `${label}.failingPixels`);
  assert.ok(passed || failingPixels > 0, `${label} failed with no failing pixels`);
  return {
    image: assertLowerHex64(comparison.image, `${label}.image`),
    passed,
    failingPixels,
    attributedPixels: assertCount(comparison.attributedPixels, `${label}.attributedPixels`),
  };
}

function parseEvidence(value: unknown, label: string): Evidence {
  const evidence = assertPlainObject(value, label, EVIDENCE_KEYS);
  return {
    file: assertNonEmptyString(evidence.file, `${label}.file`),
    sha256: assertLowerHex64(evidence.sha256, `${label}.sha256`),
  };
}

function parseSkippedTest(value: unknown, label: string): SkippedTest {
  const skip = assertPlainObject(value, label, SKIPPED_KEYS);
  return {
    test: assertNonEmptyString(skip.test, `${label}.test`),
    limitation: assertNonEmptyString(skip.limitation, `${label}.limitation`),
    image: assertLowerHex64(skip.image, `${label}.image`),
    native: parseAttributedComparison(skip.native, `${label}.native`),
    reference: parseAttributedComparison(skip.reference, `${label}.reference`),
    evidence: parseEvidence(skip.evidence, `${label}.evidence`),
  };
}

function isFullyAttributed(skip: SkippedTest): boolean {
  return [skip.native, skip.reference].every(
    (side) => side.attributedPixels === side.failingPixels,
  );
}

/** Parse a receipt's skipped rows: unique tests, a real failure in each, no pixel left over. */
export function parseSkippedTests(value: unknown, label: string): readonly SkippedTest[] {
  const skipped = parseArray(value, label, parseSkippedTest);
  indexUnique(skipped, (skip) => skip.test, label);
  for (const skip of skipped) {
    assert.ok(
      !skip.native.passed || !skip.reference.passed,
      `${label} skips "${skip.test}", which failed no comparison`,
    );
    assert.ok(
      isFullyAttributed(skip),
      `${label} skips "${skip.test}" with failing pixels that are not attributed`,
    );
  }
  return skipped;
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function parsePixel(value: unknown, label: string): readonly [number, number] {
  const [x, y, ...rest] = parseArray(value, label, assertCount);
  assert.ok(x !== undefined && y !== undefined && rest.length === 0, `${label} must be [x, y]`);
  return [x, y];
}

function parseAttributedPixels(value: unknown, label: string): AttributedPixels {
  const side = assertPlainObject(value, label, ATTRIBUTED_PIXELS_KEYS);
  const pixels = parseArray(side.pixels, `${label}.pixels`, parsePixel);
  const byRow = pixels.toSorted(([ax, ay], [bx, by]) => ay - by || ax - bx);
  return {
    image: assertLowerHex64(side.image, `${label}.image`),
    count: pixels.length,
    sha256: sha256(byRow.map(([x, y]) => `${x} ${y}\n`).join("")),
  };
}

function readAttribution(path: string): Attribution {
  const bytes = readFileSync(path);
  const file = basename(path);
  const attribution = assertPlainObject(
    parseStrictJson(bytes.toString("utf8")),
    file,
    ATTRIBUTION_KEYS,
  );
  assert.equal(attribution.schema, SCENE_ATTRIBUTION_SCHEMA, `${file}.schema mismatch`);
  return {
    limitation: assertNonEmptyString(attribution.limitation, `${file}.limitation`),
    test: assertNonEmptyString(attribution.test, `${file}.test`),
    run: parseAttributedRun(attribution.run, `${file}.run`),
    image: assertLowerHex64(attribution.image, `${file}.image`),
    reference: parseAttributedPixels(attribution.reference, `${file}.reference`),
    native: parseAttributedPixels(attribution.native, `${file}.native`),
    evidence: { file, sha256: sha256(bytes) },
  };
}

/** Every way the attributed pixels are not the ones that failed. */
function pixelMismatches(
  side: string,
  attributed: AttributedPixels,
  compared: Comparison,
): readonly string[] {
  if (attributed.image !== compared.image) return [`${side} image`];
  if (attributed.sha256 === compared.failingPixelsSha256) return [];
  const counts = `${attributed.count} attributed, ${compared.failingPixels} failing`;
  return [`${side} pixels (${counts})`];
}

/** Ids of the limitations that an attribution can name. */
function attributableTo({ limitations }: ScoreSceneMatrixOptions): readonly string[] {
  return limitations.filter(({ scene }) => !scene).map(({ id }) => id);
}

/** Lists the scene as a known failure, or says how it is worse than the policy recorded. */
function acceptKnownFailure(
  scene: string,
  limitation: KnownLimitation,
  { frame, native, lostWork }: ComparedScene,
): SceneOutcome {
  const failure = describeKnownFailure(scene, limitation.id, { frame, native, lostWork });
  const regressions = findRegressions(limitation, failure);
  if (regressions.length === 0) return { kind: SCENE_OUTCOME.KNOWN_FAILURE, failure };
  return failed(`worse than the known failure ${limitation.id}: ${regressions.join(", ")}`);
}

/** Lists the scene as skipped, or gives every way the attribution does not describe it. */
function skipScene(
  attribution: Attribution,
  frame: ComparedFrame,
  native: Comparison,
  options: ScoreSceneMatrixOptions,
): SceneOutcome {
  const { test, limitation, evidence } = attribution;
  const checks: readonly (readonly [string, boolean])[] = [
    ["limitation", attributableTo(options).includes(limitation)],
    ["run", isDeepStrictEqual(attribution.run, options.run)],
    ["frame", attribution.image === frame.image],
  ];
  const mismatches = checks
    .filter(([, matches]) => !matches)
    .map(([check]) => check)
    .concat(
      pixelMismatches("reference", attribution.reference, frame.reference),
      pixelMismatches("native", attribution.native, native),
    );
  if (mismatches.length > 0) return failed(`attribution does not match: ${mismatches.join(", ")}`);
  const skip = {
    test,
    limitation,
    image: frame.image,
    native: attributedComparison(native, attribution.native),
    reference: attributedComparison(frame.reference, attribution.reference),
    evidence,
  };
  return { kind: SCENE_OUTCOME.SKIPPED, skip };
}

function attributedComparison(
  { image, passed, failingPixels }: Comparison,
  attributed: AttributedPixels,
): AttributedComparison {
  return { image, passed, failingPixels, attributedPixels: attributed.count };
}

function failed(reason: string): SceneOutcome {
  return { kind: SCENE_OUTCOME.FAILED, reason };
}

/** Why the frame could not be compared with one of its images, or null if it was with each. */
function findObstacle({ reference, native }: ComparedFrame): string | null {
  if (reference.incomparable !== null) return `reference: ${reference.incomparable}`;
  if (native && native.incomparable !== null) return `native: ${native.incomparable}`;
  return null;
}

/** Scores one scene. `attributions` loses the record it consumes, so leftovers are detectable. */
function scoreScene(
  { scene, frame, lostWork }: RecordedScene,
  attributions: Map<string, Attribution>,
  options: ScoreSceneMatrixOptions,
): SceneOutcome {
  if (!frame) return failed("rendered no frame");
  const obstacle = findObstacle(frame);
  if (obstacle !== null) {
    // Pixels attributed in such a frame prove nothing, so it is never skipped.
    attributions.delete(scene);
    return failed(obstacle);
  }
  const { reference, native } = frame;
  if (reference.passed && (native === null || native.passed)) return { kind: SCENE_OUTCOME.PASSED };
  if (!native) return failed("differs from the reference and has no native comparison");
  const known = options.limitations.find((limitation) => limitation.scene?.test === scene);
  if (known) return acceptKnownFailure(scene, known, { frame, native, lostWork });
  if (attributableTo(options).length === 0) return failed("differs");
  const attribution = attributions.get(scene);
  if (!attribution) return failed("differs with no attribution");
  attributions.delete(scene);
  return skipScene(attribution, frame, native, options);
}

/** Hold the plan to the policy's digest, so a partial run cannot stand in for it. */
function digestPlan(
  scenes: Iterable<string>,
  nativeImages: NativeImages,
  expectedSha256: string,
): string {
  const native = Object.entries(nativeImages).flatMap(([category, images]) =>
    Object.keys(images).map((scene) => `native ${category}/${scene}\n`),
  );
  const lines = Array.from(scenes, (scene) => `waffle ${scene}\n`).concat(native);
  const digest = sha256(lines.toSorted().join(""));
  assert.ok(
    digest === expectedSha256,
    `the scenes are not the full plan in the hardware policy: their digest is ${digest}, expected ${expectedSha256}`,
  );
  return digest;
}

/** Read every scene of the accepted folders. Throws unless they form a complete set of this run. */
function readScenes(
  options: ScoreSceneMatrixOptions,
  nativeImages: NativeImages,
): ReadonlyMap<string, RecordedScene> {
  const { browser, wasmSha256, adapter } = options.run;
  const knownLosses = new Map(
    options.limitations.flatMap(({ scene }) =>
      scene?.lostWork ? [[scene.test, scene.lostWork] as const] : [],
    ),
  );
  const { folders, problems } = checkSceneMatrix(options.folders);
  const reasons = folders.flatMap((folder) =>
    folder.interrupted ? [] : folder.problems.map((problem) => `${folder.directory}: ${problem}`),
  );
  const refused = reasons.concat(problems);
  assertNone(refused, `the scene folders are not a complete set:\n${refused.join("\n")}`);
  const scenes = folders.flatMap(({ directory, record }) => {
    if (!record) return [];
    assert.ok(
      record.browserVersion === browser.version,
      `${directory} ran in browser ${record.browserVersion} but the receipt says ${browser.version}`,
    );
    return readHarnessOutput(directory, record, { wasmSha256, adapter, nativeImages, knownLosses });
  });
  return indexUnique(scenes, ({ scene }) => scene, "the scene folders");
}

/** Derive the suite's counts from the recorded run. Throws when it cannot be scored at all. */
export function scoreSceneMatrix(options: ScoreSceneMatrixOptions): SceneMatrixScore {
  const { vendor, architecture } = options.run.adapter;
  const nativeImages = readNativeImages(`${vendor}/${architecture}`);
  const scenes = readScenes(options, nativeImages);
  const inventorySha256 = digestPlan(scenes.keys(), nativeImages, options.inventorySha256);
  const attributions = indexUnique(
    options.attributions.map(readAttribution),
    ({ test }) => test,
    "the attributions",
  );

  const passed = new Set<string>();
  const skipped: SkippedTest[] = [];
  const knownFailures: KnownFailure[] = [];
  const failures: string[] = [];
  for (const [scene, recorded] of scenes) {
    const outcome = scoreScene(recorded, attributions, options);
    if (outcome.kind === SCENE_OUTCOME.PASSED) passed.add(scene);
    if (outcome.kind === SCENE_OUTCOME.SKIPPED) skipped.push(outcome.skip);
    if (outcome.kind === SCENE_OUTCOME.KNOWN_FAILURE) knownFailures.push(outcome.failure);
    if (outcome.kind === SCENE_OUTCOME.FAILED) failures.push(`${scene}: ${outcome.reason}`);
  }
  const unused = Array.from(attributions.keys());
  assertNone(unused, `attributions are unused: ${unused}`);
  const fixed = options.limitations.flatMap(({ id, scene }) =>
    scene && passed.has(scene.test) ? [`${scene.test} (${id})`] : [],
  );
  assertNone(
    fixed,
    `known failures pass now, delete their entries from the hardware policy: ${fixed}`,
  );
  return {
    planned: scenes.size,
    passed: passed.size,
    failed: failures.length,
    skipped,
    knownFailures,
    inventorySha256,
    failures,
  };
}
