import { WASI_EMULATION, type StaticLibraryRecipe } from "../../scripts/recipe.ts"
import { FULL_TEST_MEMORY } from "../../scripts/test-memory.ts"

/** CMake output directory base, so the test programs land in `tbb_release/` on every compiler. */
const OUTPUT_DIR_BASE = "tbb"

/**
 * The 120 doctest programs upstream registers with CTest for a static, hwloc-free build, split
 * into parts that CI runs in a process each. The split bounds the Workers one process creates and
 * balances the time the parts take.
 */
export const ONETBB_TEST_PARTS = [
  ["conformance_concurrent_queue"],
  ["test_task_group"],
  [
    "conformance_async_node",
    "conformance_blocked_range",
    "conformance_broadcast_node",
    "conformance_concurrent_map",
    "conformance_concurrent_set",
    "conformance_concurrent_unordered_set",
    "conformance_continue_node",
    "conformance_indexer_node",
    "conformance_parallel_for",
    "conformance_parallel_invoke",
    "conformance_task_arena",
    "test_arena_priorities",
    "test_blocked_range",
    "test_concurrent_vector",
    "test_eh_thread",
    "test_flow_graph_priorities",
    "test_flow_graph_whitebox",
    "test_global_control",
    "test_hw_concurrency",
    "test_input_node",
    "test_intrusive_list",
    "test_join_node_msg_key_matching",
    "test_limiter_node",
    "test_parallel_for_each",
    "test_priority_queue_node",
    "test_profiling",
  ],
  [
    "conformance_allocators",
    "conformance_concurrent_unordered_map",
    "conformance_enumerable_thread_specific",
    "conformance_graph",
    "conformance_limiter_node",
    "conformance_multifunction_node",
    "conformance_parallel_pipeline",
    "conformance_parallel_scan",
    "conformance_split_node",
    "conformance_task_group",
    "conformance_version",
    "conformance_write_once_node",
    "test_allocators",
    "test_buffer_node",
    "test_concurrent_monitor",
    "test_eh_flow_graph",
    "test_enumerable_thread_specific",
    "test_indexer_node",
    "test_join_node",
    "test_mutex",
    "test_overwrite_node",
    "test_parallel_for",
    "test_parallel_pipeline",
    "test_parallel_reduce",
    "test_parallel_scan",
    "test_scheduler_mix",
    "test_task_arena",
    "test_tbb_version",
  ],
  [
    "conformance_blocked_range2d",
    "conformance_blocked_range3d",
    "conformance_collaborative_call_once",
    "conformance_combinable",
    "conformance_concurrent_hash_map",
    "conformance_concurrent_lru_cache",
    "conformance_concurrent_priority_queue",
    "conformance_global_control",
    "conformance_join_node",
    "conformance_overwrite_node",
    "conformance_parallel_for_each",
    "conformance_parallel_reduce",
    "conformance_priority_queue_node",
    "conformance_resumable_tasks",
    "test_async_node",
    "test_broadcast_node",
    "test_collaborative_call_once",
    "test_concurrent_hash_map",
    "test_concurrent_lru_cache",
    "test_concurrent_priority_queue",
    "test_concurrent_queue_whitebox",
    "test_concurrent_unordered_map",
    "test_flow_graph",
    "test_function_node",
    "test_handle_perror",
    "test_join_node_preview",
    "test_queue_node",
    "test_resumable_tasks",
    "test_semaphore",
    "test_split_node",
    "test_task",
    "test_tbb_header",
    "test_write_once_node",
  ],
  [
    "conformance_blocked_nd_range",
    "conformance_buffer_node",
    "conformance_composite_node",
    "conformance_concurrent_vector",
    "conformance_function_node",
    "conformance_input_node",
    "conformance_mutex",
    "conformance_parallel_sort",
    "conformance_queue_node",
    "conformance_sequencer_node",
    "conformance_task_group_context",
    "conformance_tick_count",
    "test_composite_node",
    "test_concurrent_map",
    "test_concurrent_queue",
    "test_concurrent_set",
    "test_concurrent_unordered_set",
    "test_continue_node",
    "test_eh_algorithms",
    "test_environment_whitebox",
    "test_join_node_key_matching_n_args",
    "test_join_node_key_matching",
    "test_join_node_msg_key_matching_n_args",
    "test_multifunction_node",
    "test_parallel_invoke",
    "test_parallel_phase",
    "test_parallel_sort",
    "test_partitioner",
    "test_sequencer_node",
    "test_tagged_msg",
    "test_tick_count",
  ],
] as const

export type OneTbbTest = (typeof ONETBB_TEST_PARTS)[number][number]

export const ONETBB_TESTS: readonly OneTbbTest[] = ONETBB_TEST_PARTS.flat()

/**
 * Programs also built with upstream's reduced thread counts (TBB_TEST_LOW_WORKLOAD), for cases
 * that otherwise start more threads than the runtime gives a process. `wasi-tests.patch` adds
 * their CMake targets and makes the threads of a loop start together.
 */
export const ONETBB_LOW_WORKLOAD_TESTS = [
  "conformance_mutex",
  "test_collaborative_call_once",
  "test_concurrent_vector",
] as const satisfies readonly OneTbbTest[]

export type OneTbbLowWorkloadTest = (typeof ONETBB_LOW_WORKLOAD_TESTS)[number]

/** CMake target and program name of a test's low-workload build. */
export function lowWorkloadProgram(test: OneTbbLowWorkloadTest): string {
  return `${test}_low_workload`
}

const TEST_PROGRAM_NAMES = (ONETBB_TESTS as readonly string[]).concat(
  ONETBB_LOW_WORKLOAD_TESTS.map(lowWorkloadProgram),
)

/**
 * oneTBB without tbbmalloc, the malloc proxy or hwloc (tbbbind): the library allocates through the
 * C library, and with no run-time loader on WASI there is nothing for it to load.
 */
export default {
  cmakeOptions: () => [
    "-DTBB_TEST=ON",
    "-DTBB_EXAMPLES=OFF",
    "-DTBBMALLOC_BUILD=OFF",
    "-DTBBMALLOC_PROXY_BUILD=OFF",
    "-DTBB_DISABLE_HWLOC_AUTOMATIC_SEARCH=ON",
    // -Werror off, as in upstream's WASM build instructions (WASM_Support.md).
    "-DTBB_STRICT=OFF",
    "-DTBB_ENABLE_IPO=OFF",
    `-DTBB_OUTPUT_DIR_BASE=${OUTPUT_DIR_BASE}`,
  ],
  libraryTargets: ["tbb"],
  // The tests measure worker idleness with getrusage (test/common/cpu_usertime.h).
  testWasiEmulations: [WASI_EMULATION.PROCESS_CLOCKS],
  testMemory: FULL_TEST_MEMORY,
  consumer: true,
  outputs: [
    "lib/libtbb.a",
    "include/oneapi/tbb.h",
    "include/tbb/tbb.h",
    "lib/cmake/TBB/TBBConfig.cmake",
    // oneTBB names its pkg-config file after the pointer width.
    "lib/pkgconfig/tbb32.pc",
  ],
  testPrograms: Object.fromEntries(
    TEST_PROGRAM_NAMES.map((name) => [
      name,
      { target: name, output: `${OUTPUT_DIR_BASE}_release/${name}.wasm` },
    ]),
  ),
} satisfies StaticLibraryRecipe
