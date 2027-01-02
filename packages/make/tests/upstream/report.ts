/** A test file of upstream's with the numbers of its checks that may fail on Waffle, and why. Any other number is unexpected. */
interface Difference {
  readonly test: string
  readonly failing: readonly number[]
  readonly cause: string
}

const DIFFERENCES: readonly Difference[] = [
  { test: "features/archives", failing: [15], cause: "They need `ar`" },
  { test: "features/jobserver", failing: [1], cause: "A mounted host folder can't hold a FIFO" },
  {
    test: "features/temp_stdin",
    failing: [1],
    cause:
      "It starts a copy of make that it then makes unexecutable, and this command always starts the same make",
  },
  { test: "targets/ONESHELL", failing: [6], cause: "Their recipes are Perl programs" },
  { test: "variables/GNUMAKEFLAGS", failing: [2], cause: "They need `grep`" },
]

/** This build leaves out what these test. */
const LEFT_OUT: readonly string[] = ["features/load", "features/loadapi", "functions/guile"]

const FAILED = "FAILED"
const MAX_DIFF_LINES = 200
const DASH_F = "options/dash-f"
// The first check has no suffix. The second has .1.
const DASH_F_FILE_NUMBERS = [24, 25, 26, 27, 28, 29, 30, 31]
const DASH_F_CAUSE =
  "On a host mount, rounding can make bye.mk look older than bye.mk.src. Remove this exception when the pinned runtime preserves timestamp order."
const EXTRA_TOUCH = `***************
*** 1,4 ****
--- 1,5 ----
  touch bye.mk.src
  touch bye.mk
+ touch bye.mk
  hello, world
  make: 'all' is up to date.
`

type Diffs = ReadonlyMap<string, string>

interface DriverReport {
  readonly output: string
  readonly tests: readonly string[]
  readonly diffsFor: (test: string) => Diffs
}

/** Only the first two lines of each context diff vary with the file names and timestamps. */
export function matchesDashF(failing: number, diffs: Diffs) {
  if (diffs.size !== failing) return false
  for (const [path, text] of diffs) {
    if (!DASH_F_FILE_NUMBERS.some((number) => path === `${DASH_F}.diff.${number}`)) return false
    if (text.split("\n").slice(2).join("\n") !== EXTRA_TOUCH) return false
  }
  return true
}

function printDiffs(test: string, diffs: Diffs) {
  const lines: string[] = []
  for (const [path, text] of diffs) {
    lines.push(path, ...text.trimEnd().split("\n", MAX_DIFF_LINES + 1))
    if (lines.length > MAX_DIFF_LINES) break
  }
  if (!lines.length) return
  console.error(lines.slice(0, MAX_DIFF_LINES).join("\n"))
  if (lines.length > MAX_DIFF_LINES)
    console.error(`${test}: truncated after ${MAX_DIFF_LINES} lines`)
}

interface Result {
  readonly test: string
  readonly failed: boolean
  readonly commandFailed: boolean
  readonly passed: number
  readonly total: number
}

const NAME = /^([a-z]+\/[\w+-]+) \.\.\./
const SUMMARY = /(ok|FAILED) +\((\d+)(?:\/(\d+))? passed\)$/
// The first error can follow the test name and dots on the same line.
const COMMAND_ERROR =
  /(?:Error running .+ \(expected \d+; got -?\d+\)|Caught signal \d+!|Test timed out after \d+ seconds)$/
/** How the driver reports a test file that didn't get to its end. Its counts can look as usual. */
const BROKEN = /^\*{3} (?:Test died|Couldn't parse|Test returned) .*/

/** The driver names a test, can print errors, and then ends with the count. A test without a count can't run there. */
function readResults(output: string) {
  const results: Result[] = []
  const skipped: string[] = []
  const broken: { test: string; line: string }[] = []
  let test = ""
  let commandFailed = false
  for (const line of output.split("\n")) {
    const next = NAME.exec(line)?.[1]
    if (next) {
      test = next
      commandFailed = false
    }
    commandFailed ||= COMMAND_ERROR.test(line)
    if (line.endsWith(" N/A")) skipped.push(test)
    if (BROKEN.test(line)) broken.push({ test, line })
    const counts = SUMMARY.exec(line)
    if (!counts) continue
    const [, status, passed, total = passed] = counts
    results.push({
      test,
      failed: status === FAILED,
      commandFailed,
      passed: Number(passed),
      total: Number(total),
    })
  }
  return { results, skipped, broken }
}

/** Returns whether the result is as expected, and prints it when it isn't the same as on Linux. */
function isExpected(result: Result, diffsFor: DriverReport["diffsFor"]) {
  const { test, failed, passed, total } = result
  const failing = total - passed
  // A file that dies can report failure even when every check passed.
  const hasFailures = failing > 0
  if (failed !== hasFailures) return false
  if (test === DASH_F) {
    // The driver counts a bad exit and different output together as one failure.
    if (result.commandFailed || !matchesDashF(failing, diffsFor(test))) return false
    if (failed) console.log(`${test}: ${failing} of ${total} fail. ${DASH_F_CAUSE}`)
    return true
  }
  const known = DIFFERENCES.find((difference) => difference.test === test)
  const expected = known?.failing ?? [0]
  if (failed || known) {
    const cause = known ? ` ${known.cause}` : ""
    console.log(`${test}: ${failing} of ${total} fail, ${expected.join(" or ")} expected.${cause}`)
  }
  return expected.includes(failing)
}

function reportDriver({ output, tests, diffsFor }: DriverReport) {
  const { results, skipped, broken } = readResults(output)
  const missing = tests.filter(
    (test) =>
      !results.some((result) => result.test === test) &&
      !(skipped.includes(test) && LEFT_OUT.includes(test)),
  )
  const unexpected = results
    .filter((result) => !isExpected(result, diffsFor))
    .map(({ test }) => test)
  const failures = missing.concat(unexpected)
  for (const test of new Set(failures.concat(broken.map((error) => error.test)))) {
    printDiffs(test, diffsFor(test))
  }
  return { results, skipped, failures: failures.concat(broken.map((error) => error.line)) }
}

/** Each driver can run the same test, with its own output and diff files. */
export function reportResults(drivers: readonly DriverReport[]) {
  const reports = drivers.map(reportDriver)
  const results = reports.flatMap((report) => report.results)
  const skipped = reports.flatMap((report) => report.skipped)
  const passed = results.reduce((sum, result) => sum + result.passed, 0)
  const total = results.reduce((sum, result) => sum + result.total, 0)
  console.log(`${passed} of ${total} checks pass in ${results.length} tests. Skipped: ${skipped}`)
  return reports.flatMap((report) => report.failures)
}
