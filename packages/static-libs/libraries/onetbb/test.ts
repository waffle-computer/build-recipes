import assert from "node:assert/strict"
import {
  CONSUMER_PROGRAM,
  type LibraryTest,
  type LibraryTestContext,
} from "../../scripts/recipe.ts"
import {
  lowWorkloadProgram,
  ONETBB_LOW_WORKLOAD_TESTS,
  ONETBB_SHARDS,
  type OneTbbLowWorkloadTest,
  type OneTbbTest,
} from "./recipe.ts"

/** Upstream test cases of a program, by doctest test-case name. */
type ProgramCases = Readonly<Partial<Record<OneTbbTest, readonly string[]>>>

/** doctest filter for a program that is skipped whole. */
const EVERY_CASE = "*"

/**
 * Cases that start more threads than the runtime gives a process (32) and pass with the reduced
 * counts of the program's low-workload build, where they run instead. In that build the threads of
 * a loop wait for each other before they start, so they do contend.
 */
const LOW_WORKLOAD_CASES = {
  // TestReaderWriterLock upgrades and downgrades under contention: 4 threads instead of 100.
  conformance_mutex: ["ISO interface test", "Shared mutexes (reader/writer) test"],
  // 16 threads instead of 256. With 32, they and oneTBB's own workers pass the limit.
  test_collaborative_call_once: ["handles exceptions - stress test"],
  // 32 threads instead of 128.
  test_concurrent_vector: ["testing find primes"],
} as const satisfies Readonly<Record<OneTbbLowWorkloadTest, readonly string[]>>

/**
 * Cases that need more than the runtime's 32 threads per process and have no low-workload build
 * that passes everywhere. A thread counts until it exits, joined or not. Past the limit thread
 * creation fails with EAGAIN, and the case throws, aborts, hangs or fails a check.
 *
 * oneTBB starts a worker per CPU, so a host with many CPUs brings the remaining cases of
 * test_resumable_tasks and test_task_arena past the limit too. The README gives the CPU count.
 */
const THREAD_LIMIT_CASES = {
  // 256 threads. With 32 in the low-workload build it still passed only 1 of 7 runs.
  test_collaborative_call_once: ["only calls once - stress test"],
  // 300 threads each. With 30, "Limited parallelism" takes 90 s on 4 CPUs and over 150 s on 28;
  // "Parallel read-write tests" takes 70 s on 4 CPUs and aborts on 28.
  test_overwrite_node: ["Limited parallelism"],
  test_write_once_node: ["Parallel read-write tests"],
  // Resumable tasks use the thread-based fallback on WASI: every suspended task parks a thread.
  test_resumable_tasks: ["Nested arena", "Nested test for suspend and resume"],
  // How many tasks are suspended at once depends on the CPU count. The first passed 99 of 100 runs
  // on 4 CPUs and none of 10 on 28; the second passed all 400 on 4, 8 and 28 CPUs and none of 150
  // on one.
  test_task: ["Isolation + resumable tasks"],
  conformance_resumable_tasks: ["Parallel test"],
  test_task_arena: [
    // An arena that waits for 255 workers; the low-workload build's 23 pass on 4 CPUs, not on 28.
    "Default workers limit",
    // Bunches of detached threads beside the arena's workers, in both builds.
    "Multiple waits",
  ],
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

/**
 * A hang cap that names the program, unlike the test's own timeout. The longest program takes
 * under three minutes on a busy machine.
 */
const PROGRAM_HANG_CAP_MS = 900_000

/** Runs a program and rejects if it has not ended within the hang cap. */
async function runCapped(run: Run, program: string, args: readonly string[]) {
  const cap = Promise.withResolvers<never>()
  const timer = setTimeout(
    () => cap.reject(new Error(`${program} hung for ${PROGRAM_HANG_CAP_MS} ms`)),
    PROGRAM_HANG_CAP_MS,
  )
  try {
    return await Promise.race([run(program, args), cap.promise])
  } finally {
    clearTimeout(timer)
  }
}

/** Runs a test program, which must exit 0, and returns its doctest report. */
async function runProgram(run: Run, program: string, args: readonly string[]): Promise<string> {
  // The harness rejects a run that ends on a signal; name the case it was running.
  const result = await runCapped(run, program, args).catch((error: unknown) => {
    throw new Error(`${program} ${args.join(" ")}`, { cause: error })
  })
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

/** Runs one shard of the upstream programs, numbered from 1. */
export function oneTbbShardTest(shard: number): LibraryTest {
  const programs = ONETBB_SHARDS[shard - 1]
  assert.ok(programs, `oneTBB has no shard ${shard}`)
  return async ({ run }) => {
    for (const program of programs) {
      await runNormalBuild(run, program)
      if (isLowWorkloadTest(program)) await runLowWorkloadBuild(run, program)
    }
  }
}

/** The consumer project's program, whose main thread must steal a worker's task. */
export default (async ({ run }) => {
  const result = await runCapped(run, CONSUMER_PROGRAM, [])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(decoder.decode(result.stdout), "stolen\n")
}) satisfies LibraryTest
