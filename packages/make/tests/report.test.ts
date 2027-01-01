import assert from "node:assert/strict"
import { test } from "node:test"
import { reportResults } from "./upstream/report.ts"

/** What the driver prints at the end of each test file. */
const good: Readonly<Record<string, string>> = {
  "features/grouped_targets": "ok     (19 passed)",
  "features/jobserver": "FAILED (16/17 passed)",
  "features/load": "N/A",
  "functions/wildcard": "ok     (9 passed)",
  "targets/ONESHELL": "FAILED (5/11 passed)",
}

/** The tests that the report doesn't accept when some of them end as `changes` says. */
function unexpected(changes: Readonly<Record<string, string>>) {
  const ends = { ...good, ...changes }
  const lines = Object.entries(ends).map(([name, end]) => `${name} ........ ${end}`)
  return reportResults(lines.join("\n"), Object.keys(good))
}

test("the report accepts the known differences", () => {
  assert.deepEqual(unexpected({}), [])
})

test("the report rejects even one failed grouped target check", () => {
  assert.deepEqual(unexpected({ "features/grouped_targets": "FAILED (18/19 passed)" }), [
    "features/grouped_targets",
  ])
})

test("the report doesn't accept a test file that dies after checks that passed", () => {
  for (const end of ["FAILED (0/0 passed)", "FAILED (4/4 passed)", "FAILED (no tests found!)"]) {
    assert.deepEqual(unexpected({ "functions/wildcard": end }), ["functions/wildcard"])
  }
  const died = "*** Test died (targets/ONESHELL): at line 40."
  const end = `\n${died}\nFAILED (5/11 passed)`
  assert.deepEqual(unexpected({ "targets/ONESHELL": end }), [died])
})

test("the report accepts only the left out features as skipped", () => {
  assert.deepEqual(unexpected({ "features/jobserver": "N/A" }), ["features/jobserver"])
})

test("the report doesn't accept another number of failures in a listed file", () => {
  for (const end of ["FAILED (6/11 passed)", "FAILED (4/11 passed)", "ok     (11 passed)"]) {
    assert.deepEqual(unexpected({ "targets/ONESHELL": end }), ["targets/ONESHELL"])
  }
  const end = "FAILED (17/19 passed)"
  assert.deepEqual(unexpected({ "features/grouped_targets": end }), ["features/grouped_targets"])
})
