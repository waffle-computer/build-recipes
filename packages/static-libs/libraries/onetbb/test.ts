import assert from "node:assert/strict"
import type { LibraryTest, LibraryTestContext } from "../../scripts/recipe.ts"
import { ONETBB_TESTS, type OneTbbTest } from "./recipe.ts"

/** Upstream test cases a program skips, by doctest test-case name. */
type CaseExclusions = Readonly<Partial<Record<OneTbbTest, readonly string[]>>>

/**
 * Cases that start more threads than the pinned runtime gives a process (four besides the main
 * thread). Thread creation fails with EAGAIN, and the case throws or aborts, even in a process of
 * its own (some only intermittently). The cases checked with a 256-thread limit all pass.
 */
const THREAD_LIMIT_CASES = {
  conformance_combinable: ["Parallel scenario"],
  conformance_concurrent_hash_map: ["testing concurrency"],
  conformance_concurrent_map: [
    "concurrent_map multithreading support",
    "concurrent_multimap multithreading support",
    "merge operations",
  ],
  conformance_concurrent_queue: [
    "testing abort operation",
    "testing concurrent operations support",
  ],
  conformance_concurrent_set: [
    "concurrent_multiset multithreading support",
    "concurrent_set multithreading support",
    "merge operations",
  ],
  conformance_concurrent_unordered_map: [
    "concurrent_unordered_map multithreading support",
    "concurrent_unordered_multimap multithreading support",
    "merge operations",
  ],
  conformance_concurrent_unordered_set: [
    "concurrent_unordered_multiset multithreading support",
    "concurrent_unordered_set multithreading support",
    "merge operations",
  ],
  conformance_enumerable_thread_specific: ["Basic ETS functionality"],
  conformance_global_control: ["concurrenct setting concurrency"],
  conformance_mutex: [
    "Basic Locable requirement test",
    "ISO interface test",
    "Shared mutexes (reader/writer) test",
  ],
  conformance_resumable_tasks: ["Parallel test"],
  test_async_node: ["Basic tests", "Lightweight tests"],
  test_broadcast_node: ["Parallel broadcasts"],
  test_buffer_node: ["Resets", "Serial and parallel test"],
  test_collaborative_call_once: [
    "only calls once - move only argument",
    "only calls once 1",
    "only calls once 2",
  ],
  test_concurrent_map: [
    "broken internal structure for multimap",
    "multithreading support in concurrent_map with elements ctor and dtor check",
    "multithreading support in concurrent_map with elements state check",
    "multithreading support in concurrent_map with greater compare",
    "multithreading support in concurrent_multimap no unique keys",
    "multithreading support in concurrent_multimap with elements ctor and dtor check",
    "multithreading support in concurrent_multimap with elements state check",
    "multithreading support in concurrent_multimap with greater compare",
    "multithreading support in concurrent_multimap with greater compare and no unique keys",
  ],
  test_concurrent_queue: ["testing work with different fypes"],
  test_concurrent_queue_whitebox: ["Test CBQ Wrapparound", "Test CQ Wrapparound"],
  test_concurrent_set: [
    "broken internal structure for multiset",
    "multithreading support in concurrent_multiset with elements ctor and dtor check",
    "multithreading support in concurrent_multiset with elements state check",
    "multithreading support in concurrent_multiset with greater compare",
    "multithreading support in concurrent_multiset with greater compare and no unique keys",
    "multithreading support in concurrent_multiset with no unique keys",
    "multithreading support in concurrent_set with elements ctor and dtor check",
    "multithreading support in concurrent_set with elements state check",
    "multithreading support in concurrent_set with greater compare",
  ],
  test_concurrent_unordered_map: [
    "multithreading support in concurrent_unordered_map with degenerate hash",
    "multithreading support in concurrent_unordered_map with elements ctor and dtor check",
    "multithreading support in concurrent_unordered_map with elements state check",
    "multithreading support in concurrent_unordered_multimap no unique keys",
    "multithreading support in concurrent_unordered_multimap with degenerate hash",
    "multithreading support in concurrent_unordered_multimap with degenerate hash and no unique keys",
    "multithreading support in concurrent_unordered_multimap with elements ctor and dtor check",
    "multithreading support in concurrent_unordered_multimap with elements state check",
  ],
  test_concurrent_unordered_set: [
    "merge and concurrent merge in concurrent_unordered_set and set with degenerate hash",
    "multithreading support in concurrent_unordered_multiset with degenerate hash",
    "multithreading support in concurrent_unordered_multiset with degenerate hash and no unique keys",
    "multithreading support in concurrent_unordered_multiset with elements ctor and dtor check",
    "multithreading support in concurrent_unordered_multiset with elements state check",
    "multithreading support in concurrent_unordered_multiset with no unique keys",
    "multithreading support in concurrent_unordered_set with degenerate hash",
    "multithreading support in concurrent_unordered_set with elements ctor and dtor check",
    "multithreading support in concurrent_unordered_set with elements state check",
  ],
  test_concurrent_vector: ["testing find primes"],
  test_enumerable_thread_specific: ["Key creation and deletion"],
  test_flow_graph_whitebox: [
    "Test buffering nodes",
    "Test continue node",
    "with queueing policy",
    "with rejecting policy",
  ],
  test_function_node: ["Lightweight testing"],
  test_global_control: ["prolong lifetime advanced", "prolong lifetime multiple wait"],
  test_limiter_node: ["Serial and parallel tests"],
  test_multifunction_node: ["Lightweight testing"],
  test_mutex: [
    "test mutex with native threads",
    "test queuing_mutex with native threads",
    "test queuing_rw_mutex with native threads",
    "test rw_mutex with native threads",
    "test spin_mutex with native threads",
    "test spin_rw_mutex with native threads",
  ],
  test_partitioner: ["Threads respect task affinity"],
  test_priority_queue_node: ["Reset tests", "Serial, parallel and reservation tests"],
  test_queue_node: ["Parallel, serial test", "Resets test"],
  test_resumable_tasks: [
    "Arena observer",
    "External threads",
    "Nested test for suspend and resume",
    "Stress test with external threads",
  ],
  test_scheduler_mix: ["Stress test with mixing functionality"],
  test_sequencer_node: ["Serial and parallel test"],
  test_task: [
    "All workers sleep",
    "Isolation + resumable tasks",
    "Test parallelism usage with parallel_for",
    "Test parallelism usage with spawn tasks in different threads",
  ],
  test_task_arena: [
    "Basic test of task_arena and task_group interoperability interface",
    "Default workers limit",
    "Delegated spawn wait",
    "Isolated execute",
    "Multiple waits",
    "Stress test enqueue with task_group from multiple threads",
    "Stress test with mixing functionality",
    "Test for concurrent functionality",
    "Test threads sleep",
    "Workers oversubscription",
  ],
  test_task_group: [
    "Arena exception handling race condition test",
    "Async task group",
    "Concurrent exception handling in task_group wait",
    "Mixed arena and task_group race test",
    "Task dispatcher exception handling race condition test",
    "Thread safety test for the task group",
    "Test safe task submit from external thread",
  ],
  test_tick_count: ["Test for subtracting calls to tick_count from different threads"],
} as const satisfies CaseExclusions

/**
 * Cases that hang or fail on the Waffle runtime even with a 256-thread limit, some of them only
 * intermittently. "parallel_for and parallel_reduce cancellation test #2" passes under wasmtime
 * with the same binary.
 */
const RUNTIME_FAILURE_CASES = {
  test_eh_algorithms: [
    "parallel_for and parallel_reduce cancellation test #2",
    "parallel_for_each cancellation test #2",
    "parallel_pipeline cancellation test #2",
    "parallel_pipeline exception handling test #2",
    "parallel_pipeline exception handling test #3",
  ],
  test_continue_node: ["Concurrency testing"],
  test_eh_flow_graph: ["Testing several threads"],
  test_flow_graph_priorities: ["Thread eager reaction"],
  test_function_node: ["Concurrency test"],
  test_multifunction_node: ["Concurrency test"],
  test_overwrite_node: ["Limited parallelism"],
  test_resumable_tasks: ["Nested arena"],
  test_write_once_node: ["Parallel read-write tests"],
} as const satisfies CaseExclusions

/**
 * "multiple help" hangs in oneTBB itself on wasm32-wasip1-threads: it also hangs under wasmtime
 * with stock wasi-sdk. The stress cases start 256 threads, past any per-process limit we pin.
 */
const UPSTREAM_CASES = {
  test_collaborative_call_once: [
    "multiple help",
    "only calls once - stress test",
    "handles exceptions - stress test",
  ],
} as const satisfies CaseExclusions

const EXCLUSIONS: readonly CaseExclusions[] = [
  THREAD_LIMIT_CASES,
  RUNTIME_FAILURE_CASES,
  UPSTREAM_CASES,
]

/**
 * Programs whose test cases each run in their own process. The runtime keeps a joined thread's slot
 * until the thread retires, and in these programs the threads of earlier cases still hold the slots
 * when later cases start theirs, so those cases fail with EAGAIN (or, in test_eh_algorithms, hang)
 * in one process but pass alone.
 * Every other program runs once, which keeps the number of runtime processes (and Bun Workers) low.
 */
const PER_CASE_PROGRAMS: ReadonlySet<OneTbbTest> = new Set([
  "conformance_enumerable_thread_specific",
  "conformance_global_control",
  "test_async_node",
  "test_eh_algorithms",
  "test_mutex",
  "test_semaphore",
  "test_task",
  "test_task_arena",
  "test_task_group",
])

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

/** Runs a test program and returns its doctest report; the program must exit 0. */
async function runProgram(run: Run, program: OneTbbTest, args: readonly string[]) {
  // The harness rejects a run that ends on a signal; name the case it was running.
  const result = await run(program, args).catch((error: unknown) => {
    throw new Error(`${program} ${args.join(" ")}`, { cause: error })
  })
  const report = decoder.decode(result.stdout)
  const failure = `${program} ${args.join(" ")}: ${report.slice(-REPORT_TAIL_CHARS)}${result.stderr}`
  assert.equal(result.code, 0, failure)
  return { report, failure }
}

/** One case per process; the summary proves the name filter selected it. */
async function runCase(run: Run, program: OneTbbTest, name: string) {
  const { report, failure } = await runProgram(run, program, [`--test-case=${doctestFilter(name)}`])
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
    if (!excluded.has(name)) await runCase(run, program, name)
  }
}

function excludeArgs(program: OneTbbTest): readonly string[] {
  const excluded = excludedCases(program)
  if (excluded.length === 0) return []
  return [`--test-case-exclude=${excluded.map(doctestFilter).join(",")}`]
}

export default (async ({ run }) => {
  for (const program of ONETBB_TESTS) {
    if (PER_CASE_PROGRAMS.has(program)) await runEachCase(run, program)
    else await runProgram(run, program, excludeArgs(program))
  }
}) satisfies LibraryTest
