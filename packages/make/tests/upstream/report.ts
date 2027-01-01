/** A test file of upstream's with the number of its checks that fail on Waffle, and why. */
interface Difference {
  readonly test: string
  readonly failing: number
  readonly cause: string
}

const SMALL_STACK = "Waffle's default C stack is too small for these long names. With 1 MiB they pass"

export const DIFFERENCES: readonly Difference[] = [
  { test: "features/archives", failing: 15, cause: "They need `ar`" },
  { test: "features/jobserver", failing: 1, cause: "A mounted host folder can't hold a FIFO" },
  { test: "features/patternrules", failing: 6, cause: SMALL_STACK },
  { test: "features/statipattrules", failing: 6, cause: SMALL_STACK },
  { test: "features/temp_stdin", failing: 1, cause: "It needs `chmod`" },
  { test: "functions/file", failing: 1, cause: SMALL_STACK },
  { test: "targets/ONESHELL", failing: 6, cause: "Their recipes are Perl programs" },
  { test: "variables/GNUMAKEFLAGS", failing: 2, cause: "They need `grep`" },
]

interface Result {
  readonly test: string
  readonly passed: number
  readonly total: number
}

const NAME = /^([a-z]+\/[\w+-]+) \.\.\./
const SUMMARY = /(?:ok|FAILED) +\((\d+)(?:\/(\d+))? passed\)$/

/** The driver names a test, can print errors, and then ends with the count. A test without a count can't run there. */
function readResults(output: string) {
  const results: Result[] = []
  const skipped: string[] = []
  let test = ""
  for (const line of output.split("\n")) {
    test = NAME.exec(line)?.[1] ?? test
    if (line.endsWith(" N/A")) skipped.push(test)
    const counts = SUMMARY.exec(line)
    if (counts) {
      results.push({ test, passed: Number(counts[1]), total: Number(counts[2] ?? counts[1]) })
    }
  }
  return { results, skipped }
}

/** Prints what differs from Linux. Returns the tests that fail more checks than `DIFFERENCES` explains. */
export function reportResults(output: string, tests: readonly string[]) {
  const { results, skipped } = readResults(output)
  const unexpected = tests.filter(
    (test) => !skipped.includes(test) && !results.some((result) => result.test === test),
  )
  for (const { test, passed, total } of results) {
    const known = DIFFERENCES.find((difference) => difference.test === test)
    const failing = total - passed
    if (failing > (known?.failing ?? 0)) unexpected.push(test)
    if (failing || known) {
      console.log(`${test}: ${failing} of ${total} fail, ${known?.failing ?? 0} expected. ${known?.cause ?? ""}`)
    }
  }
  const passed = results.reduce((sum, result) => sum + result.passed, 0)
  const total = results.reduce((sum, result) => sum + result.total, 0)
  console.log(`${passed} of ${total} checks pass in ${results.length} tests. Skipped: ${skipped}`)
  return unexpected
}
