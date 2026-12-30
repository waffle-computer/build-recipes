import assert from "node:assert/strict"
import type { RunResult } from "./protocol.ts"

/** Python's unittest: `FAIL: test_x (module.Case.test_x) (subtest='a')`. */
const UNITTEST_FAILURE = /^(?:FAIL|ERROR): (\w+) \(([\w.]+)\)(?: (.+))?$/gm
/** Blender's mesh comparison tests: `FAILED Name test with the following:`. */
const MESH_TEST_FAILURE = /^FAILED (\S+) test with/gm
const TRACEBACK = "Traceback (most recent call last):"
const OUTPUT_TAIL_LINES = 60

/** A test that fails for a known reason. Anything else it does, passing included, is an error. */
export interface ExpectedFailure {
  readonly reason: string
  /**
   * The exact cases that fail, for a script that reports each case. A pattern stands for many
   * cases that fail alike; `error` then pins how many.
   */
  readonly cases?: readonly string[] | RegExp
  /** Text in what the script ends with: its last traceback and anything after it. */
  readonly error?: string
  /** The exception expected in each individual unittest report, before its overall summary. */
  readonly caseError?:
    | string
    | {
        readonly count: number
        readonly defaultError: string
        readonly byName: Readonly<Record<string, string>>
      }
}

/** Names of the failed cases in a script's output, each with its subtest parameters. */
export function failedCases(output: string): readonly string[] {
  const unittest = Array.from(output.matchAll(UNITTEST_FAILURE), ([, name, , parameters]) =>
    parameters === undefined ? name! : `${name} ${parameters}`,
  )
  const mesh = Array.from(output.matchAll(MESH_TEST_FAILURE), ([, name]) => name!)
  const failures = Array.from(new Set(unittest.concat(mesh)))
  failures.sort()
  return failures
}

function ending(output: string): string {
  return output.slice(Math.max(0, output.lastIndexOf(TRACEBACK)))
}

function checkCases(failed: readonly string[], expected: ExpectedFailure, tail: string): void {
  const { cases = [] } = expected
  if (cases instanceof RegExp) {
    assert.deepEqual(
      failed.filter((name) => !cases.test(name)),
      [],
      `Failed cases${tail}`,
    )
    assert.ok(expected.error, "A case pattern needs an error that pins the number of cases")
    return
  }
  assert.deepEqual(failed, cases.toSorted(), `Failed cases${tail}`)
}

function checkCaseErrors(output: string, cause: NonNullable<ExpectedFailure["caseError"]>): void {
  const reports = Array.from(output.matchAll(UNITTEST_FAILURE))
  assert.ok(reports.length, "Missing unittest errors")
  if (typeof cause !== "string") {
    const names = new Set(reports.map((report) => report[2]!))
    assert.equal(reports.length, cause.count, "Unexpected number of unittest reports")
    assert.equal(names.size, cause.count, "Duplicate unittest report")
    for (const name of Object.keys(cause.byName)) {
      assert.ok(names.has(name), `Missing unittest report for ${name}`)
    }
  }
  for (const [index, report] of reports.entries()) {
    const section = ending(output.slice(report.index, reports[index + 1]?.index))
    const matches =
      typeof cause === "string"
        ? section.includes(`\n${cause}`)
        : section.split("\n").includes(cause.byName[report[2]!] ?? cause.defaultError)
    assert.ok(matches, `Another error in ${report[0]}: ${outputTail(section)}`)
  }
}

function outputTail(output: string): string {
  return output.trimEnd().split("\n").slice(-OUTPUT_TAIL_LINES).join("\n")
}

/** Compare one run with what is known about its test. */
export function checkOutcome(
  run: Pick<RunResult, "code" | "ending">,
  output: string,
  expected?: ExpectedFailure,
): void {
  const tail = `\n${outputTail(output)}`
  assert.notEqual(run.code, null, `Blender did not exit by itself: ${run.ending}${tail}`)
  if (expected === undefined) {
    assert.deepEqual(failedCases(output), [], `Failed cases${tail}`)
    assert.equal(run.code, 0, `Exit code ${run.code}${tail}`)
    return
  }
  const failed = failedCases(output)
  // One upstream script exits with 0 whatever its cases do, so the status alone proves nothing.
  const passes = run.code === 0 && failed.length === 0
  assert.ok(!passes, `Passes now, so drop its expected failure: ${expected.reason}`)
  checkCases(failed, expected, tail)
  if (expected.caseError) checkCaseErrors(output, expected.caseError)
  if (expected.error) assert.ok(ending(output).includes(expected.error), `Another error${tail}`)
}
