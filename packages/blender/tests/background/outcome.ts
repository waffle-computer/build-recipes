import assert from "node:assert/strict"
import type { RunResult } from "./protocol.ts"

/** Python's unittest: `FAIL: test_x (module.Case.test_x) (subtest='a')`. */
const UNITTEST_FAILURE = /^(?:FAIL|ERROR): (\S+) \([^)]*\)(?: (.+))?$/gm
/** Blender's mesh comparison tests: `FAILED Name test with the following:`. */
const MESH_TEST_FAILURE = /^FAILED (\S+) test with/gm
const OUTPUT_TAIL_LINES = 60

/** A test that fails for a known reason. Anything else it does, passing included, is an error. */
export interface ExpectedFailure {
  readonly reason: string
  /** The exact cases that fail, for a script that reports each case. */
  readonly cases?: readonly string[]
  /** Text the script stops with, for one that cannot run its cases. */
  readonly error?: string
}

/** Names of the failed cases in a script's output, each with its subtest parameters. */
export function failedCases(output: string): readonly string[] {
  const unittest = Array.from(output.matchAll(UNITTEST_FAILURE), ([, name, parameters]) =>
    parameters === undefined ? name! : `${name} ${parameters}`,
  )
  const mesh = Array.from(output.matchAll(MESH_TEST_FAILURE), ([, name]) => name!)
  return Array.from(new Set(unittest.concat(mesh))).toSorted()
}

function outputTail(output: string): string {
  return output.trimEnd().split("\n").slice(-OUTPUT_TAIL_LINES).join("\n")
}

/** Compare one run with what is known about its test. */
export function checkOutcome(
  { code, ending }: Pick<RunResult, "code" | "ending">,
  output: string,
  expected?: ExpectedFailure,
): void {
  const tail = `\n${outputTail(output)}`
  assert.notEqual(code, null, `Blender did not exit by itself: ${ending}${tail}`)
  if (expected === undefined) {
    assert.deepEqual(failedCases(output), [], `Failed cases${tail}`)
    assert.equal(code, 0, `Exit code ${code}${tail}`)
    return
  }
  assert.notEqual(code, 0, `Passes now, so drop its expected failure: ${expected.reason}`)
  assert.deepEqual(failedCases(output), (expected.cases ?? []).toSorted(), `Failed cases${tail}`)
  if (expected.error) assert.ok(output.includes(expected.error), `Another error${tail}`)
}
