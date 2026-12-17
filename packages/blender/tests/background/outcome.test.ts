import assert from "node:assert/strict"
import { describe, test } from "bun:test"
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

  test("rejects an expected failure that passes now, or fails differently", () => {
    const expected = { reason: "known", error: "No module named 'numpy'" }
    assert.throws(() => checkOutcome({ code: 0, ending: "exited" }, "", expected), /Passes now/)
    assert.throws(() => checkOutcome(EXITED, "Segmentation fault", expected), /Another error/)
    checkOutcome(EXITED, "ModuleNotFoundError: No module named 'numpy'", expected)
  })

  test("rejects a run that never exited", () => {
    const killed = { code: null, ending: "deadline" }
    assert.throws(() => checkOutcome(killed, "", { reason: "known" }), /did not exit.*deadline/)
  })
})
