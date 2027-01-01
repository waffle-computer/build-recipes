/** A test file of upstream's with the numbers of its checks that may fail on Waffle, and why. Any other number is unexpected. */
interface Difference {
  readonly test: string
  readonly failing: readonly number[]
  readonly cause: string
}

const SMALL_STACK = "Waffle's default C stack is too small for these long names. With 1 MiB they pass"

const DIFFERENCES: readonly Difference[] = [
  { test: "features/archives", failing: [15], cause: "They need `ar`" },
  {
    test: "features/grouped_targets",
    failing: [0, 1],
    cause: "`touch` from coreutils can date a file up to 0.6 ms ahead, which makes a newer file look older",
  },
  { test: "features/jobserver", failing: [1], cause: "A mounted host folder can't hold a FIFO" },
  { test: "features/patternrules", failing: [6], cause: SMALL_STACK },
  { test: "features/statipattrules", failing: [6], cause: SMALL_STACK },
  {
    test: "features/temp_stdin",
    failing: [1],
    cause: "It starts a copy of make that it then makes unexecutable, and this command always starts the same make",
  },
  { test: "functions/file", failing: [1], cause: SMALL_STACK },
  { test: "targets/ONESHELL", failing: [6], cause: "Their recipes are Perl programs" },
  { test: "variables/GNUMAKEFLAGS", failing: [2], cause: "They need `grep`" },
]

/** This build leaves out what these test. */
const LEFT_OUT: readonly string[] = ["features/load", "features/loadapi", "functions/guile"]

const FAILED = "FAILED"

interface Result {
  readonly test: string
  readonly failed: boolean
  readonly passed: number
  readonly total: number
}

const NAME = /^([a-z]+\/[\w+-]+) \.\.\./
const SUMMARY = /(ok|FAILED) +\((\d+)(?:\/(\d+))? passed\)$/
/** How the driver reports a test file that didn't get to its end. Its counts can look as usual. */
const BROKEN = /^\*{3} (?:Test died|Couldn't parse|Test returned) .*/

/** The driver names a test, can print errors, and then ends with the count. A test without a count can't run there. */
function readResults(output: string) {
  const results: Result[] = []
  const skipped: string[] = []
  const broken: string[] = []
  let test = ""
  for (const line of output.split("\n")) {
    test = NAME.exec(line)?.[1] ?? test
    if (line.endsWith(" N/A")) skipped.push(test)
    if (BROKEN.test(line)) broken.push(line)
    const counts = SUMMARY.exec(line)
    if (!counts) continue
    const [, status, passed, total = passed] = counts
    results.push({
      test,
      failed: status === FAILED,
      passed: Number(passed),
      total: Number(total),
    })
  }
  return { results, skipped, broken }
}

/** Returns whether the result is as expected, and prints it when it isn't the same as on Linux. */
function isExpected({ test, failed, passed, total }: Result) {
  const known = DIFFERENCES.find((difference) => difference.test === test)
  const failing = total - passed
  const expected = known?.failing ?? [0]
  if (failed || known) {
    const cause = known ? ` ${known.cause}` : ""
    console.log(`${test}: ${failing} of ${total} fail, ${expected.join(" or ")} expected.${cause}`)
  }
  // A test file that dies or returns an error fails even when all checks before that passed.
  return failed === failing > 0 && expected.includes(failing)
}

/** Prints what differs from Linux. Returns the tests that don't end as `DIFFERENCES` and `LEFT_OUT` say. */
export function reportResults(output: string, tests: readonly string[]) {
  const { results, skipped, broken } = readResults(output)
  const missing = tests.filter(
    (test) =>
      !results.some((result) => result.test === test) &&
      !(skipped.includes(test) && LEFT_OUT.includes(test)),
  )
  const unexpected = results.filter((result) => !isExpected(result)).map(({ test }) => test)
  const passed = results.reduce((sum, result) => sum + result.passed, 0)
  const total = results.reduce((sum, result) => sum + result.total, 0)
  console.log(`${passed} of ${total} checks pass in ${results.length} tests. Skipped: ${skipped}`)
  return missing.concat(unexpected, broken)
}
