import assert from "node:assert/strict"
import type { LibraryTest, LibraryTestContext } from "../../scripts/recipe.ts"
import { OPENEXR_CORE_TESTS, OPENEXR_TESTS, OPENEXR_UTIL_TESTS } from "./recipe.ts"

/** The upstream test programs write their scratch files under /var/tmp, as on any POSIX host. */
const SCRATCH_DIRECTORY = "/var/tmp"
const MILLISECONDS_PER_SECOND = 1000

interface OpenExrCase {
  readonly program: string
  readonly args: readonly string[]
}

const IEX_TEST: OpenExrCase = { program: "IexTest", args: [] }
const CASES: readonly OpenExrCase[] = [IEX_TEST].concat(
  programCases("OpenEXRCoreTest", OPENEXR_CORE_TESTS),
  programCases("OpenEXRTest", OPENEXR_TESTS),
  programCases("OpenEXRUtilTest", OPENEXR_UTIL_TESTS),
)

/**
 * The OpenEXRTest cases that take most of the suite's time. Each group is a part and the other cases
 * are the last one. A retry repeats one part, at most 40% of the suite: the first case alone takes
 * that long.
 */
const SLOW_CASES: readonly (readonly string[])[] = [
  ["testMultiTiledPartThreading"],
  ["testScanLineApi", "testHuf", "testTiledLineOrder"],
  [
    "testRgbaThreading",
    "testOptimizedInterleavePatterns",
    "testSharedFrameBuffer",
    "testMultiPartFileMixingBasic",
  ],
]

function programCases(program: string, names: readonly string[]): readonly OpenExrCase[] {
  return names.map((name) => ({ program, args: [name] }))
}

function slowCase(name: string): OpenExrCase {
  const found = CASES.find(({ program, args }) => program === "OpenEXRTest" && args[0] === name)
  assert.ok(found, `Unknown OpenEXRTest case: ${name}`)
  return found
}

async function runCase(run: LibraryTestContext["run"], { program, args }: OpenExrCase) {
  const label = [program].concat(args).join(" ")
  // A hung guest can block this process's timers, so name the case before it runs.
  console.log(`${label}: started`)
  const started = performance.now()
  const result = await run(program, args)
  assert.equal(result.code, 0, `${label}: ${result.stderr}`)
  console.log(
    `${label}: passed in ${((performance.now() - started) / MILLISECONDS_PER_SECOND).toFixed(1)} s`,
  )
}

function runCases(cases: readonly OpenExrCase[]): LibraryTest {
  return async ({ runtime, run }) => {
    await runtime.filesystem.mkdirp(SCRATCH_DIRECTORY)
    for (const entry of cases) await runCase(run, entry)
  }
}

const slowParts = SLOW_CASES.map((names) => names.map(slowCase))
const slow = new Set(slowParts.flat())
const otherCases = CASES.filter((entry) => !slow.has(entry))

export default slowParts.concat([otherCases]).map(runCases) satisfies readonly LibraryTest[]
