import assert from "node:assert/strict"
import {
  CONSUMER_PROGRAM,
  type LibraryTest,
  type LibraryTestContext,
} from "../../scripts/recipe.ts"
import {
  lowWorkloadProgram,
  ONETBB_LOW_WORKLOAD_TESTS,
  ONETBB_TEST_PARTS,
  type OneTbbLowWorkloadTest,
  type OneTbbTest,
} from "./recipe.ts"

/** Upstream test cases of a program, by doctest test-case name. */
type ProgramCases = Readonly<Partial<Record<OneTbbTest, readonly string[]>>>

/** doctest filter for a program that is skipped whole. */
const EVERY_CASE = "*"

/**
 * Cases that start more threads than the runtime gives a process (128), or that take minutes with
 * upstream's count. They pass with the reduced counts of the program's low-workload build, where
 * they run instead. In that build the threads of a loop wait for each other before they start, so
 * they do contend.
 */
const LOW_WORKLOAD_CASES = {
  // TestReaderWriterLock upgrades and downgrades under contention: 4 threads instead of 100. With
  // 100, one of three runs took over 150 s.
  conformance_mutex: ["Shared mutexes (reader/writer) test"],
  // 32 threads instead of 256.
  test_collaborative_call_once: ["handles exceptions - stress test"],
} as const satisfies Readonly<Record<OneTbbLowWorkloadTest, readonly string[]>>

/**
 * Cases that need more than the runtime's 128 threads per process and have no low-workload build
 * that passes everywhere. A thread counts until it exits, joined or not. Past the limit thread
 * creation fails with EAGAIN, and the case throws, aborts, hangs or fails a check.
 *
 * oneTBB starts a worker per CPU, so a host with many CPUs can bring more cases past the limit. The
 * README gives the CPU count.
 */
const THREAD_LIMIT_CASES = {
  // 256 threads.
  test_collaborative_call_once: ["only calls once - stress test"],
  // 300 threads each. With 30, "Limited parallelism" takes 90 s on 4 CPUs and over 150 s on 28;
  // "Parallel read-write tests" takes 70 s on 4 CPUs and aborts on 28.
  test_overwrite_node: ["Limited parallelism"],
  test_write_once_node: ["Parallel read-write tests"],
  // Resumable tasks use the thread-based fallback on WASI: every suspended task parks a thread.
  // Both still run after 150 s on 4 CPUs.
  test_resumable_tasks: ["Nested arena", "Nested test for suspend and resume"],
  // An arena that waits for 255 workers; the low-workload build's 23 pass on 4 CPUs, not on 28.
  test_task_arena: ["Default workers limit"],
} as const satisfies ProgramCases

/**
 * Cases that pass but create and join about 10,000 threads (at most 10 at once). That takes
 * about 280 s each on the Waffle runtime against about 1 s under wasmtime, which would add over
 * 13 minutes to the compute group.
 */
const SLOW_THREAD_CREATION_CASES = {
  test_continue_node: ["Concurrency testing"],
  test_function_node: ["Concurrency test"],
  test_multifunction_node: ["Concurrency test"],
} as const satisfies ProgramCases

/**
 * Cases that pass but create more than 1,000 threads each. Every guest thread is a new Bun Worker,
 * and Bun 1.4.4 can corrupt its allocator's heap when a Worker exits: about 2 crashes per 100,000
 * Workers. Re-enable with Worker reuse or Bun 1.5.
 */
const WORKER_CHURN_CASES = {
  // 1,003 threads.
  conformance_combinable: ["Parallel scenario"],
  // Its two cases, "Test CQ Wrapparound" and "Test CBQ Wrapparound": 4,000 threads each.
  test_concurrent_queue_whitebox: [EVERY_CASE],
  // 2,000 threads.
  test_enumerable_thread_specific: ["Key creation and deletion"],
  // 1,001 threads.
  test_global_control: ["test concurrent task_scheduler_handle destruction"],
  // 1,008 threads.
  test_limiter_node: ["Serial and parallel tests"],
  // 3,914 threads.
  test_resumable_tasks: ["Stress test with external threads"],
} as const satisfies ProgramCases

/**
 * A case that is right and fails now and then, in 4 of 13 runs of CI. The monotonic clocks of two
 * threads can be a few microseconds apart, so the later of two readings can be the smaller one.
 * waffle-computer/kernel#2710 repairs that. Remove this list with the first runtime that has it.
 */
const CLOCK_ORDER_CASES = {
  test_tick_count: ["Test for subtracting calls to tick_count from different threads"],
} as const satisfies ProgramCases

/**
 * Programs with no doctest case to run here, checked by exit status alone. test_tbb_version is a
 * compile-time check. The only cases of the other two need setrlimit (test_eh_thread) and CPU
 * affinity (test_hw_concurrency), which WASI lacks.
 */
const CASELESS_PROGRAMS: ReadonlySet<OneTbbTest> = new Set([
  "test_eh_thread",
  "test_hw_concurrency",
  "test_tbb_version",
])

/** Cases a program's normal build leaves out. */
const EXCLUSIONS: readonly ProgramCases[] = [
  LOW_WORKLOAD_CASES,
  THREAD_LIMIT_CASES,
  SLOW_THREAD_CREATION_CASES,
  WORKER_CHURN_CASES,
  CLOCK_ORDER_CASES,
]

/** doctest splits filters on commas; a literal comma in a test-case name is escaped. */
function doctestFilter(names: readonly string[]): string {
  return names.map((name) => name.replaceAll(",", "\\,")).join(",")
}

/** doctest's closing summary, e.g. `test cases: 1 | 1 passed | 0 failed | 14 skipped`. */
const SUMMARY = /test cases:\s*\d+\s*\|\s*(\d+) passed\s*\|\s*(\d+) failed/
/** Enough of the doctest report to name the failing case. */
const REPORT_TAIL_CHARS = 4_000

const decoder = new TextDecoder()

type Run = LibraryTestContext["run"]

function excludedCases(program: OneTbbTest): readonly string[] {
  return EXCLUSIONS.flatMap((exclusions) => exclusions[program] ?? [])
}

/** Runs a test program, which must exit 0, and returns its doctest report. */
async function runProgram(run: Run, program: string, args: readonly string[]): Promise<string> {
  const result = await run(program, args)
  const report = `${program} ${args.join(" ")}: ${decoder.decode(result.stdout)}${result.stderr}`
  assert.equal(result.code, 0, report.slice(-REPORT_TAIL_CHARS))
  return report
}

/** The number of cases that passed, from a report that must show no failed case. */
function passedCases(report: string): number {
  const summary = SUMMARY.exec(report)
  assert.ok(summary && Number(summary[2]) === 0, report.slice(-REPORT_TAIL_CHARS))
  return Number(summary[1])
}

/** Runs a program's normal build without its excluded cases. */
async function runNormalBuild(run: Run, program: OneTbbTest) {
  const excluded = excludedCases(program)
  if (excluded.includes(EVERY_CASE)) return
  const args = excluded.length === 0 ? [] : [`--test-case-exclude=${doctestFilter(excluded)}`]
  const report = await runProgram(run, program, args)
  if (CASELESS_PROGRAMS.has(program)) return
  assert.ok(passedCases(report) > 0, `${program} ran no case`)
}

function isLowWorkloadTest(program: OneTbbTest): program is OneTbbLowWorkloadTest {
  return (ONETBB_LOW_WORKLOAD_TESTS as readonly OneTbbTest[]).includes(program)
}

/** Runs the cases a program's low-workload build exists for; every one must pass. */
async function runLowWorkloadBuild(run: Run, program: OneTbbLowWorkloadTest) {
  const cases = LOW_WORKLOAD_CASES[program]
  const report = await runProgram(run, lowWorkloadProgram(program), [
    `--test-case=${doctestFilter(cases)}`,
  ])
  assert.equal(passedCases(report), cases.length, `${program} skipped a low-workload case`)
}

function runPrograms(programs: readonly OneTbbTest[]): LibraryTest {
  return async ({ run }) => {
    for (const program of programs) {
      await runNormalBuild(run, program)
      if (isLowWorkloadTest(program)) await runLowWorkloadBuild(run, program)
    }
  }
}

/** The consumer project's program, whose main thread must steal a worker's task. */
const runConsumer: LibraryTest = async ({ run }) => {
  const result = await run(CONSUMER_PROGRAM, [])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(decoder.decode(result.stdout), "stolen\n")
}

export default [runConsumer].concat(
  ONETBB_TEST_PARTS.map(runPrograms),
) satisfies readonly LibraryTest[]
