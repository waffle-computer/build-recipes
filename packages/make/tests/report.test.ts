import assert from "node:assert/strict"
import { test } from "node:test"
import { reportResults } from "./upstream/report.ts"

/** What the driver prints at the end of each test file. */
const good: Readonly<Record<string, string>> = {
  "features/grouped_targets": "ok     (19 passed)",
  "features/jobserver": "FAILED (16/17 passed)",
  "features/load": "N/A",
  "features/patternrules": "FAILED (66/72 passed)",
  "functions/wildcard": "ok     (9 passed)",
}

/** The tests that the report doesn't accept when some of them end as `changes` says. */
function unexpected(changes: Readonly<Record<string, string>>) {
  const ends = { ...good, ...changes }
  const lines = Object.entries(ends).map(([name, end]) => `${name} ........ ${end}`)
  return reportResults(lines.join("\n"), Object.keys(good))
}

test("the report accepts the known differences", () => {
  assert.deepEqual(unexpected({}), [])
  assert.deepEqual(unexpected({ "features/grouped_targets": "FAILED (18/19 passed)" }), [])
})

test("the report doesn't accept a test file that dies after checks that passed", () => {
  for (const end of ["FAILED (0/0 passed)", "FAILED (4/4 passed)", "FAILED (no tests found!)"]) {
    assert.deepEqual(unexpected({ "functions/wildcard": end }), ["functions/wildcard"])
  }
  const died = "*** Test died (features/patternrules): at line 400."
  const end = `\n${died}\nFAILED (66/72 passed)`
  assert.deepEqual(unexpected({ "features/patternrules": end }), [died])
})

test("the report accepts only the left out features as skipped", () => {
  assert.deepEqual(unexpected({ "features/jobserver": "N/A" }), ["features/jobserver"])
})

test("the report doesn't accept another number of failures in a listed file", () => {
  for (const end of ["FAILED (71/72 passed)", "FAILED (65/72 passed)", "ok     (72 passed)"]) {
    assert.deepEqual(unexpected({ "features/patternrules": end }), ["features/patternrules"])
  }
  const end = "FAILED (17/19 passed)"
  assert.deepEqual(unexpected({ "features/grouped_targets": end }), ["features/grouped_targets"])
})
