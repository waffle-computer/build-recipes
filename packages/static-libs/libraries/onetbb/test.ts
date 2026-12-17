import assert from "node:assert/strict"
import type { LibraryTest, LibraryTestContext } from "../../scripts/recipe.ts"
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
  test_task_arena: [
    // global_control(max_allowed_parallelism, 256) and an arena that waits for 255 workers.
    "Default workers limit",
    // Bunches of 4-7 detached threads plus arena workers: 38.
    "Multiple waits",
  ],
} as const satisfies CaseExclusions

/**
 * Cases that hang on wasm32-wasip1-threads under wasmtime too, with the same binary built against
 * stock wasi-sdk, some of them intermittently. They pass natively.
 */
const WASM_HANG_CASES = {
  test_collaborative_call_once: ["multiple help"],
  test_eh_algorithms: [
    "parallel_for and parallel_reduce cancellation test #2",
    "parallel_for_each cancellation test #2",
    "parallel_pipeline cancellation test #2",
  ],
  test_eh_flow_graph: ["Testing several threads"],
  test_flow_graph_priorities: ["Thread eager reaction"],
} as const satisfies CaseExclusions

/**
 * Cases that hang on the Waffle runtime only. They use three threads and pass under wasmtime with
 * the same binary in under a second; on the Waffle runtime they hang (600 s).
 */
const RUNTIME_FAILURE_CASES = {
  test_eh_algorithms: [
    "parallel_pipeline exception handling test #2",
    "parallel_pipeline exception handling test #3",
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

const EXCLUSIONS: readonly CaseExclusions[] = [
  THREAD_LIMIT_CASES,
  WASM_HANG_CASES,
  RUNTIME_FAILURE_CASES,
  SLOW_THREAD_CREATION_CASES,
  WORKER_CHURN_CASES,
]

/**
 * Programs whose test cases each run in their own process. Run as one process, test_eh_algorithms
 * hangs (twice in two runs, 400 s cap), while each of its cases passes alone.
 * Every other program runs once, which keeps the number of runtime processes (and Bun Workers) low.
 */
const PER_CASE_PROGRAMS: ReadonlySet<OneTbbTest> = new Set(["test_eh_algorithms"])

/** doctest splits filters on commas; a literal comma in a test-case name is escaped. */
function doctestFilter(name: string): string {
  return name.replaceAll(",", "\\,")
}

/** `--list-test-cases` prints the names between two rules of `=`. */
const LIST_RULE = /^=+$/
/** doctest's closing summary, e.g. `test cases: 1 | 1 passed | 0 failed | 14 skipped`. */
const SUMMARY = /test cases:\s*\d+\s*\|\s*(\d+) passed\s*\|\s*(\d+) failed/
/** Enough of the doctest report to name the failing case. */
const REPORT_TAIL_CHARS = 4_000

const decoder = new TextDecoder()

type Run = LibraryTestContext["run"]

function excludedCases(program: OneTbbTest): readonly string[] {
  return EXCLUSIONS.flatMap((exclusions) => exclusions[program] ?? [])
}

/** Runs a test program; it must exit 0 and its summary must show that it ran a case. */
async function runProgram(run: Run, program: OneTbbTest, args: readonly string[]) {
  // The harness rejects a run that ends on a signal; name the case it was running.
  const result = await run(program, args).catch((error: unknown) => {
    throw new Error(`${program} ${args.join(" ")}`, { cause: error })
  })
  const report = decoder.decode(result.stdout)
  const failure = `${program} ${args.join(" ")}: ${report.slice(-REPORT_TAIL_CHARS)}${result.stderr}`
  assert.equal(result.code, 0, failure)
  const summary = SUMMARY.exec(report)
  assert.ok(summary && Number(summary[1]) > 0 && Number(summary[2]) === 0, failure)
}

async function listTestCases(run: Run, program: OneTbbTest): Promise<ReadonlySet<string>> {
  const listed = await run(program, ["--list-test-cases"])
  assert.equal(listed.code, 0, `${program} --list-test-cases: ${listed.stderr}`)
  const lines = decoder.decode(listed.stdout).split("\n")
  const first = lines.findIndex((line) => LIST_RULE.test(line))
  const last = lines.findLastIndex((line) => LIST_RULE.test(line))
  assert.ok(first >= 0 && last > first, `${program} listed no test cases`)
  return new Set(lines.slice(first + 1, last))
}

async function runEachCase(run: Run, program: OneTbbTest) {
  const cases = await listTestCases(run, program)
  const excluded = new Set(excludedCases(program))
  for (const name of excluded) assert.ok(cases.has(name), `${program} has no case "${name}"`)
  for (const name of cases) {
    if (excluded.has(name)) continue
    await runProgram(run, program, [`--test-case=${doctestFilter(name)}`])
  }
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
      if (PER_CASE_PROGRAMS.has(program)) await runEachCase(run, program)
      else await runProgram(run, program, excludeArgs(program))
    }
  }
}
