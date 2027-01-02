import assert from "node:assert/strict"
import { test } from "node:test"
import { matchesDashF, reportResults } from "./upstream/report.ts"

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
  return reportResults([
    { output: lines.join("\n"), tests: Object.keys(good), diffsFor: () => new Map() },
  ])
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

const DASH_F = "options/dash-f"
const EXTRA_TOUCH = `*** work/options/dash-f.base.24	Sat Jan  2 00:50:23 2027
--- work/options/dash-f.log.24	Sat Jan  2 00:50:23 2027
***************
*** 1,4 ****
--- 1,5 ----
  touch bye.mk.src
  touch bye.mk
+ touch bye.mk
  hello, world
  make: 'all' is up to date.
`

function dashFDiffs(fileNumbers: readonly number[], text = EXTRA_TOUCH) {
  return new Map(fileNumbers.map((number) => [`${DASH_F}.diff.${number}`, text]))
}

test("dash-f accepts exactly one extra touch per affected check", () => {
  assert.ok(matchesDashF(0, dashFDiffs([])))
  assert.ok(matchesDashF(2, dashFDiffs([24, 31])))
  assert.ok(matchesDashF(8, dashFDiffs([24, 25, 26, 27, 28, 29, 30, 31])))
  assert.ok(!matchesDashF(1, dashFDiffs([5])))
  assert.ok(!matchesDashF(2, dashFDiffs([24])))
  assert.ok(!matchesDashF(1, dashFDiffs([24, 31])))
})

test("dash-f rejects any other change in the output", () => {
  for (const diff of [
    EXTRA_TOUCH.replace("+ touch bye.mk", "+ touch hello.mk"),
    EXTRA_TOUCH.replace("+ touch bye.mk", "+ touch bye.mk\n+ touch bye.mk"),
    EXTRA_TOUCH.replace("hello, world", "goodbye, world"),
  ]) {
    assert.ok(!matchesDashF(1, dashFDiffs([24], diff)))
  }
})

function dashFDriver(status: string, fileNumbers: readonly number[]) {
  return {
    output: `${DASH_F} ........ ${status}`,
    tests: [DASH_F],
    diffsFor: () => dashFDiffs(fileNumbers),
  }
}

test("the report checks each driver's own dash-f diffs", () => {
  const failed = "FAILED (31/32 passed)"
  const passed = dashFDriver("ok     (32 passed)", [])
  const expected = dashFDriver(failed, [24])
  assert.deepEqual(reportResults([passed, expected]), [])
  assert.deepEqual(reportResults([expected, dashFDriver(failed, [])]), [DASH_F])
})

test("a matching dash-f diff cannot excuse a test that died", () => {
  const died = "*** Test died (options/dash-f): at line 40."
  const driver = dashFDriver(`\n${died}\nFAILED (31/32 passed)`, [24])
  assert.deepEqual(reportResults([driver]), [died])
})

const WRONG_STATUS = "Error running /tmp/bin/make (expected 0; got 512)"

test("a matching dash-f diff cannot excuse a command failure", () => {
  for (const error of [
    WRONG_STATUS,
    "\nError running /tmp/bin/make (expected 512; got 0)",
    "\nCaught signal 9!",
    "\nTest timed out after 60 seconds",
  ]) {
    const driver = dashFDriver(`${error}\nFAILED (31/32 passed)`, [31])
    assert.deepEqual(reportResults([driver]), [DASH_F])
  }
})

test("a status error in another test does not disqualify dash-f", () => {
  const driver = dashFDriver("FAILED (31/32 passed)", [31])
  const other = `targets/ONESHELL ........ ${WRONG_STATUS}\nFAILED (5/11 passed)`
  const output = `${other}\n${driver.output}`
  const tests = ["targets/ONESHELL", DASH_F]
  assert.deepEqual(reportResults([{ ...driver, output, tests }]), [])
})
