import assert from "node:assert/strict"
import { describe, test } from "bun:test"
import { EXPECTED_FAILURES } from "./expected-failures.ts"
import { checkOutcome, failedCases } from "./outcome.ts"

const EXITED = { code: 1, ending: "exited" } as const
const UNITTEST_OUTPUT = `
FAIL: test_b (__main__.Case.test_b)
Traceback (most recent call last):
ERROR: test_a (__main__.Case.test_a) (file_type='AVIF', planes=24)
FAIL: test_b (__main__.Case.test_b)
FAILED (failures=2, errors=1)
`

describe("outcome of a background test", () => {
  test("names each failed unittest case once, with its subtest", () => {
    assert.deepEqual(failedCases(UNITTEST_OUTPUT), [
      "test_a (file_type='AVIF', planes=24)",
      "test_b",
    ])
  })

  test("takes nothing else for a failed case", () => {
    const report = "ERROR: F-Curve (datapath: 'location') doesn't belong to the channel bag\n"
    assert.deepEqual(failedCases(report), [])
  })

  test("names failed mesh comparisons", () => {
    assert.deepEqual(failedCases("FAILED CubeMaskFirst test with the following:\n"), [
      "CubeMaskFirst",
    ])
  })

  test("accepts exactly the expected cases", () => {
    const cases = ["test_b", "test_a (file_type='AVIF', planes=24)"]
    checkOutcome(EXITED, UNITTEST_OUTPUT, { reason: "known", cases })
    assert.throws(() => checkOutcome(EXITED, UNITTEST_OUTPUT), /Failed cases/)
    assert.throws(
      () => checkOutcome(EXITED, UNITTEST_OUTPUT, { reason: "known", cases: ["test_b"] }),
      /Failed cases/,
    )
  })

  test("finds failed cases even when the script exits with 0", () => {
    const cases = ["test_b", "test_a (file_type='AVIF', planes=24)"]
    const exited = { code: 0, ending: "exited" }
    checkOutcome(exited, UNITTEST_OUTPUT, { reason: "known", cases })
    assert.throws(() => checkOutcome(exited, UNITTEST_OUTPUT), /Failed cases/)
  })

  test("rejects an expected failure that passes now, or fails differently", () => {
    const expected = { reason: "known", error: "No module named 'numpy'" }
    assert.throws(() => checkOutcome({ code: 0, ending: "exited" }, "", expected), /Passes now/)
    assert.throws(() => checkOutcome(EXITED, "Segmentation fault", expected), /Another error/)
    checkOutcome(EXITED, "ModuleNotFoundError: No module named 'numpy'", expected)
  })

  test("compares the error with the last traceback only", () => {
    const traceback = "Traceback (most recent call last):\n"
    const output = `${traceback}ModuleNotFoundError: a\n${traceback}ModuleNotFoundError: b\n`
    checkOutcome(EXITED, output, { reason: "known", error: "Error: b" })
    assert.throws(
      () => checkOutcome(EXITED, output, { reason: "known", error: "Error: a" }),
      /Another error/,
    )
  })

  test("accepts a pattern of cases together with their number", () => {
    const expected = { reason: "known", cases: /^test_/, error: "FAILED (failures=2, errors=1)" }
    checkOutcome(EXITED, UNITTEST_OUTPUT, expected)
    const others = { reason: "known", cases: /^test_a/, error: expected.error }
    assert.throws(() => checkOutcome(EXITED, UNITTEST_OUTPUT, others), /Failed cases/)
    const unpinned = { reason: "known", cases: /^test_/ }
    assert.throws(() => checkOutcome(EXITED, UNITTEST_OUTPUT, unpinned), /pins the number/)
  })

  test("checks each traceback even when the names and summary still match", () => {
    const cause = "ModuleNotFoundError: No module named 'numpy'"
    const expected = {
      reason: "known",
      cases: /^test_/,
      caseError: cause,
      error: "FAILED (errors=2)",
    }
    const report = (name: string) =>
      `ERROR: ${name} (Case.${name})\nTraceback (most recent call last):\n${cause}\n`
    const output = report("test_a") + report("test_b") + expected.error
    checkOutcome(EXITED, output, expected)
    assert.throws(
      () => checkOutcome(EXITED, output.replace(cause, "RuntimeError: unexpected"), expected),
      /Another error in ERROR: test_a/,
    )
    assert.throws(() => checkOutcome(EXITED, expected.error, expected), /Missing unittest errors/)
  })

  test("distinguishes both size-one font failures from missing idiff", () => {
    const expected = EXPECTED_FAILURES.script_pyapi_blf_buffer
    const report = (group: string, cause: string) =>
      `FAIL: test_buffer_font_size_1 (__main__.${group}.test_buffer_font_size_1)\n` +
      `Traceback (most recent call last):\nAssertionError: ${cause}\n`
    const idiff = "'' is not true : idiff not found, set IDIFF_BIN or install OpenImageIO"
    const wrap = "Tuples differ: (62, 39) != (61, 42)"
    const stress = "Tuples differ: (3, 2) != (3, 4)"
    const output =
      Array.from({ length: 78 }, (_, i) => report(`Other${i}`, idiff)).join("") +
      report("TestCombiningWordWrap", wrap) +
      report("TestStressEdgeParams", stress) +
      "FAILED (failures=80)"
    const check = (text: string) => checkOutcome(EXITED, text, expected)
    check(output)
    assert.throws(() => check(output.replace(idiff, "unrelated assertion")), /Another error/)
    assert.throws(() => check(output.replace(wrap, stress)), /Another error/)
    assert.throws(
      () => check(output.replace("TestStressEdgeParams", "Other78").replace(stress, idiff)),
      /Missing unittest report/,
    )
    assert.throws(() => check(output.replace("Other1.", "Other0.")), /Duplicate unittest report/)
    assert.throws(
      () => check(output.replace(report("Other0", idiff), "")),
      /number of unittest reports/,
    )
  })

  test("rejects a run that never exited", () => {
    const killed = { code: null, ending: "deadline" }
    assert.throws(() => checkOutcome(killed, "", { reason: "known" }), /did not exit.*deadline/)
  })
})
