/**
 * A scene that the hardware policy names as a known failure. It is counted neither as passed nor as
 * skipped: the receipt lists it with what was measured. `scene-matrix.ts` writes such a row and
 * `hardware-qualification-receipt.ts` holds it to the policy again at release.
 */
import assert from "node:assert/strict"
import { assertLowerHex64, assertNonEmptyString, assertPlainObject } from "../tools/json-strict.ts"
import { assertBoolean, assertCount, indexUnique, parseArray } from "./evidence-parse.ts"
import {
  COMPARISON_SIDES,
  type KnownLimitation,
  type RecordedDifference,
} from "./qualification-policy.ts"
import type { ComparedFrame, Comparison } from "./scene-harness.ts"

const KNOWN_FAILURE_KEYS = ["test", "limitation", "image", ...COMPARISON_SIDES] as const
const MEASURED_KEYS = ["image", "passed", "failingPixels", "largestDifference"] as const

export interface MeasuredComparison {
  readonly image: string
  readonly passed: boolean
  readonly failingPixels: number
  /** In steps of an 8-bit channel. Null if `oiiotool` reported none. */
  readonly largestDifference: number | null
}

export interface KnownFailure {
  readonly test: string
  readonly limitation: string
  /** SHA-256 of the frame. */
  readonly image: string
  readonly reference: MeasuredComparison
  readonly native: MeasuredComparison
}

function parseMeasured(value: unknown, label: string): MeasuredComparison {
  const side = assertPlainObject(value, label, MEASURED_KEYS)
  const { largestDifference } = side
  return {
    image: assertLowerHex64(side.image, `${label}.image`),
    passed: assertBoolean(side.passed, `${label}.passed`),
    failingPixels: assertCount(side.failingPixels, `${label}.failingPixels`),
    largestDifference:
      largestDifference === null
        ? null
        : assertCount(largestDifference, `${label}.largestDifference`),
  }
}

function parseKnownFailure(value: unknown, label: string): KnownFailure {
  const row = assertPlainObject(value, label, KNOWN_FAILURE_KEYS)
  const test = assertNonEmptyString(row.test, `${label}.test`)
  const reference = parseMeasured(row.reference, `${label}.reference`)
  const native = parseMeasured(row.native, `${label}.native`)
  assert.ok(!reference.passed || !native.passed, `${label} lists "${test}", which passed`)
  return {
    test,
    limitation: assertNonEmptyString(row.limitation, `${label}.limitation`),
    image: assertLowerHex64(row.image, `${label}.image`),
    reference,
    native,
  }
}

export function parseKnownFailures(value: unknown, label: string): readonly KnownFailure[] {
  const rows = parseArray(value, label, parseKnownFailure)
  indexUnique(rows, ({ test }) => test, label)
  return rows
}

function measured(comparison: Comparison): MeasuredComparison {
  const { image, passed, failingPixels, largestDifference } = comparison
  return { image, passed, failingPixels, largestDifference }
}

export function describeKnownFailure(
  test: string,
  limitation: string,
  frame: ComparedFrame,
  native: Comparison,
): KnownFailure {
  return {
    test,
    limitation,
    image: frame.image,
    reference: measured(frame.reference),
    native: measured(native),
  }
}

function worseThan(recorded: RecordedDifference, found: MeasuredComparison): readonly string[] {
  if (found.passed) return []
  const worse: string[] = []
  if (found.failingPixels > recorded.failingPixels) {
    worse.push(`${found.failingPixels} failing pixels, recorded ${recorded.failingPixels}`)
  }
  if (found.largestDifference === null || found.largestDifference > recorded.largestDifference) {
    const largest = found.largestDifference ?? "unknown"
    worse.push(`largest difference ${largest}, recorded ${recorded.largestDifference}`)
  }
  return worse
}

/** Every way the scene is worse than the policy recorded it. */
export function findRegressions(
  { scene }: KnownLimitation,
  failure: KnownFailure,
): readonly string[] {
  if (!scene) return []
  return COMPARISON_SIDES.flatMap((side) =>
    worseThan(scene.recorded[side], failure[side]).map((worse) => `${side}: ${worse}`),
  )
}
