import assert from "node:assert/strict"
import {
  CONSUMER_PROGRAM,
  type LibraryTest,
  type LibraryTestContext,
} from "../../scripts/recipe.ts"
import { ONETBB_SHARDS, type OneTbbTest } from "./recipe.ts"

/** Upstream test cases a program skips, by doctest test-case name. */
type CaseExclusions = Readonly<Partial<Record<OneTbbTest, readonly string[]>>>

/**
 * Cases that hold more threads than the runtime gives a process (32). A thread holds its slot until
 * it is joined, so threads that have finished but are not yet joined count too. The counts are the
 * peak of created-but-unjoined threads under wasmtime with the same test program. Thread creation
 * fails with EAGAIN, and the case throws, aborts or (for resumable tasks) traps; some pass when
 * early threads finish quickly enough.
 */
const THREAD_LIMIT_CASES = {
  // TestReaderWriterLock: NativeParallelFor(10000, grain 100), 103 and 100 threads.
  conformance_mutex: ["ISO interface test", "Shared mutexes (reader/writer) test"],
  // 256 threads each.
  test_collaborative_call_once: [
    "only calls once - stress test",
    "handles exceptions - stress test",
  ],
  // TimeFindPrimes(128): 128 threads.
  test_concurrent_vector: ["testing find primes"],
  // NativeParallelFor(300): 300 threads.
  test_overwrite_node: ["Limited parallelism"],
  test_write_once_node: ["Parallel read-write tests"],
  // Resumable tasks use the thread-based fallback on WASI: every suspended task parks a thread.
  // Under wasmtime "Nested arena" peaks at 800-900 live threads and "Nested test for suspend and
  // resume" passes 96 before it hangs there too. With a 32-thread cap oneTBB's suspend path traps
  // when it cannot create the thread, under wasmtime as well.
  test_resumable_tasks: ["Nested arena", "Nested test for suspend and resume"],
  // How many tasks suspend at once depends on timing: 17-36 threads (over 32 in 8 of 25 runs), and
  // 7-75 (over 32 in 69 of 600). Past the cap the case hangs.
  test_task: ["Isolation + resumable tasks"],
  conformance_resumable_tasks: ["Parallel test"],
  test_task_arena: [
    // global_control(max_allowed_parallelism, 256) and an arena that waits for 255 workers.
    "Default workers limit",
    // Bunches of 4-7 detached threads plus arena workers: 38.
    "Multiple waits",
  ],
} as const satisfies CaseExclusions

/**
 * Cases that pass but create and join about 10,000 threads (at most 10 at once). That takes
 * about 280 s each on the Waffle runtime against about 1 s under wasmtime, which would add over
 * 13 minutes to the compute group.
 */
const SLOW_THREAD_CREATION_CASES = {
  test_continue_node: ["Concurrency testing"],
  test_function_node: ["Concurrency test"],
  test_multifunction_node: ["Concurrency test"],
} as const satisfies CaseExclusions

/**
 * Every guest thread is a new Bun Worker, and Bun 1.4.4 can corrupt its allocator's heap when a
 * Worker exits: 3 crashes in about 123,000 Workers over 8 runs. A case that creates more threads
 * than this in one go is skipped, to keep each shard's crash chance low.
 */
const MAX_CASE_THREADS = 1_000

/**
 * Bun 1.4.4 Worker-teardown crash; re-enable with Worker reuse or Bun 1.5. These cases pass. The
 * numbers are the threads each one creates, all above MAX_CASE_THREADS.
 */
const WORKER_CHURN_CASE_THREADS = {
  conformance_combinable: { "Parallel scenario": 1_003 },
  test_concurrent_queue_whitebox: { "Test CQ Wrapparound": 4_000, "Test CBQ Wrapparound": 4_000 },
  test_enumerable_thread_specific: { "Key creation and deletion": 2_000 },
  test_global_control: { "test concurrent task_scheduler_handle destruction": 1_001 },
  test_limiter_node: { "Serial and parallel tests": 1_008 },
  test_resumable_tasks: { "Stress test with external threads": 3_914 },
} as const satisfies Readonly<Partial<Record<OneTbbTest, Readonly<Record<string, number>>>>>

const WORKER_CHURN_CASES: CaseExclusions = Object.fromEntries(
  Object.entries(WORKER_CHURN_CASE_THREADS).map(([program, cases]) => [
    program,
    Object.entries(cases)
      .filter(([, threads]) => threads > MAX_CASE_THREADS)
      .map(([name]) => name),
  ]),
)

/** Programs that are skipped whole because every case is in one of the lists. */
const SKIPPED_PROGRAMS: ReadonlySet<OneTbbTest> = new Set(["test_concurrent_queue_whitebox"])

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

const EXCLUSIONS: readonly CaseExclusions[] = [
  THREAD_LIMIT_CASES,
  SLOW_THREAD_CREATION_CASES,
  WORKER_CHURN_CASES,
]

/** doctest splits filters on commas; a literal comma in a test-case name is escaped. */
function doctestFilter(name: string): string {
  return name.replaceAll(",", "\\,")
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

/** Runs a test program; it must exit 0 and, if it has cases, its summary must show one passed. */
async function runProgram(run: Run, program: OneTbbTest, args: readonly string[]) {
  // The harness rejects a run that ends on a signal; name the case it was running.
  const result = await runCapped(run, program, args).catch((error: unknown) => {
    throw new Error(`${program} ${args.join(" ")}`, { cause: error })
  })
  const report = decoder.decode(result.stdout)
  const failure = `${program} ${args.join(" ")}: ${report.slice(-REPORT_TAIL_CHARS)}${result.stderr}`
  assert.equal(result.code, 0, failure)
  if (CASELESS_PROGRAMS.has(program)) return
  const summary = SUMMARY.exec(report)
  assert.ok(summary && Number(summary[1]) > 0 && Number(summary[2]) === 0, failure)
}

function excludeArgs(program: OneTbbTest): readonly string[] {
  const excluded = excludedCases(program)
  if (excluded.length === 0) return []
  return [`--test-case-exclude=${excluded.map(doctestFilter).join(",")}`]
}

/** Runs one shard of the upstream programs, numbered from 1. */
export function oneTbbShardTest(shard: number): LibraryTest {
  const programs = ONETBB_SHARDS[shard - 1]
  assert.ok(programs, `oneTBB has no shard ${shard}`)
  return async ({ run }) => {
    for (const program of programs) {
      if (SKIPPED_PROGRAMS.has(program)) continue
      await runProgram(run, program, excludeArgs(program))
    }
  }
}

/** The consumer project's program, whose main thread must steal a worker's task. */
export default (async ({ run }) => {
  const result = await runCapped(run, CONSUMER_PROGRAM, [])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(decoder.decode(result.stdout), "stolen\n")
}) satisfies LibraryTest
