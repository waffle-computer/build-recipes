/**
 * A scene that the hardware policy names as a known failure. It is counted neither as passed nor as
 * skipped: the receipt lists it with what was measured. `scene-matrix.ts` writes such a row and
 * `hardware-qualification-receipt.ts` holds it to the policy again at release.
 */
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { assertLowerHex64, assertNonEmptyString, assertPlainObject } from "../tools/json-strict.ts";
import { assertBoolean, assertCount, indexUnique, parseArray } from "./evidence-parse.ts";
import {
  COMPARISON_SIDES,
  type ComparisonSide,
  type KnownLimitation,
  type RecordedDifference,
} from "./qualification-policy.ts";
import {
  assertMeasurementAgrees,
  type ComparedFrame,
  type Comparison,
  type LostWork,
} from "./scene-harness.ts";

const KNOWN_FAILURE_KEYS = [
  "test",
  "limitation",
  "image",
  ...COMPARISON_SIDES,
  "lostWork",
] as const;
const MEASURED_KEYS = ["image", "passed", "failingPixels", "largestDifference"] as const;
const LOST_WORK_KEYS = ["messages", "logSha256"] as const;

export interface MeasuredComparison {
  readonly image: string;
  readonly passed: boolean;
  readonly failingPixels: number;
  /** In steps of an 8-bit channel. Null if `oiiotool` reported none, so no pixel is over the limit. */
  readonly largestDifference: number | null;
}

export interface KnownFailure {
  readonly test: string;
  readonly limitation: string;
  /** SHA-256 of the frame. */
  readonly image: string;
  readonly reference: MeasuredComparison;
  readonly native: MeasuredComparison;
  /** Null if the policy names no lost work for this scene. */
  readonly lostWork: LostWork | null;
}

function parseMeasured(value: unknown, label: string): MeasuredComparison {
  const side = assertPlainObject(value, label, MEASURED_KEYS);
  const { largestDifference } = side;
  const comparison = {
    image: assertLowerHex64(side.image, `${label}.image`),
    passed: assertBoolean(side.passed, `${label}.passed`),
    failingPixels: assertCount(side.failingPixels, `${label}.failingPixels`),
    largestDifference:
      largestDifference === null
        ? null
        : assertCount(largestDifference, `${label}.largestDifference`),
  };
  assertMeasurementAgrees(comparison, label);
  return comparison;
}

function parseLostWork(value: unknown, label: string): LostWork | null {
  if (value === null) return null;
  const lost = assertPlainObject(value, label, LOST_WORK_KEYS);
  const messages = parseArray(lost.messages, `${label}.messages`, assertNonEmptyString);
  assert.ok(messages.length > 0, `${label} names no message`);
  return { messages, logSha256: assertLowerHex64(lost.logSha256, `${label}.logSha256`) };
}

function parseKnownFailure(value: unknown, label: string): KnownFailure {
  const row = assertPlainObject(value, label, KNOWN_FAILURE_KEYS);
  const test = assertNonEmptyString(row.test, `${label}.test`);
  const reference = parseMeasured(row.reference, `${label}.reference`);
  const native = parseMeasured(row.native, `${label}.native`);
  assert.ok(!reference.passed || !native.passed, `${label} lists "${test}", which passed`);
  return {
    test,
    limitation: assertNonEmptyString(row.limitation, `${label}.limitation`),
    image: assertLowerHex64(row.image, `${label}.image`),
    reference,
    native,
    lostWork: parseLostWork(row.lostWork, `${label}.lostWork`),
  };
}

export function parseKnownFailures(value: unknown, label: string): readonly KnownFailure[] {
  const rows = parseArray(value, label, parseKnownFailure);
  indexUnique(rows, ({ test }) => test, label);
  return rows;
}

function measured(comparison: Comparison): MeasuredComparison {
  const { image, passed, failingPixels, largestDifference } = comparison;
  return { image, passed, failingPixels, largestDifference };
}

export interface ComparedScene {
  readonly frame: ComparedFrame;
  readonly native: Comparison;
  readonly lostWork: LostWork | null;
}

export function describeKnownFailure(
  test: string,
  limitation: string,
  { frame, native, lostWork }: ComparedScene,
): KnownFailure {
  return {
    test,
    limitation,
    image: frame.image,
    reference: measured(frame.reference),
    native: measured(native),
    lostWork,
  };
}

/** A comparison that passed is held to the record too: it can tolerate a few pixels far off. */
function worseThan(recorded: RecordedDifference, found: MeasuredComparison): readonly string[] {
  const worse: string[] = [];
  if (found.failingPixels > recorded.failingPixels) {
    worse.push(`${found.failingPixels} failing pixels, recorded ${recorded.failingPixels}`);
  }
  const largestDifference = found.largestDifference ?? 0;
  if (largestDifference > recorded.largestDifference) {
    worse.push(`largest difference ${largestDifference}, recorded ${recorded.largestDifference}`);
  }
  return worse;
}

const listMessages = (messages: readonly string[]) => messages.join(" | ") || "nothing";

function otherLoss(recorded: readonly string[], found: readonly string[]): readonly string[] {
  if (isDeepStrictEqual(recorded.toSorted(), found.toSorted())) return [];
  return [`lost ${listMessages(found)}, recorded ${listMessages(recorded)}`];
}

/** Every way the scene is worse than the policy recorded it, or lost other work. */
export function findRegressions(
  { scene }: KnownLimitation,
  failure: KnownFailure,
): readonly string[] {
  if (!scene) return [];
  const worse = COMPARISON_SIDES.flatMap((side) =>
    worseThan(scene.recorded[side], failure[side]).map((reason) => `${side}: ${reason}`),
  );
  return worse.concat(otherLoss(scene.lostWork ?? [], failure.lostWork?.messages ?? []));
}

function summarizeSide(side: ComparisonSide, found: MeasuredComparison): string {
  const { failingPixels, largestDifference } = found;
  return `${side} ${failingPixels} pixels over the limit, largest difference ${largestDifference ?? 0} of 255`;
}

/** What this run measured, for the person running `emit`. */
export function summarizeKnownFailure(failure: KnownFailure): string {
  const sides = COMPARISON_SIDES.map((side) => summarizeSide(side, failure[side]));
  const lost = failure.lostWork ? [`lost work: ${listMessages(failure.lostWork.messages)}`] : [];
  return sides.concat(lost).join("; ");
}
