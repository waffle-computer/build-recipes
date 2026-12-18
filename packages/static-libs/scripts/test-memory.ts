import assert from "node:assert/strict"
import {
  admittedMaximumPages,
  PROGRAM_MAX_MEMORY_BYTES,
  SHARED_MEMORY_MAX_PAGES,
  THREAD_DEFAULT_MEMORY_PAGES,
  WASI_THREADS_TARGET,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"

/** Wasm linear memory for a recipe's upstream test programs, in bytes (multiples of 64 KiB). */
export interface TestProgramMemory {
  /** Memory the program starts with; the linker's minimum when absent. */
  readonly initialBytes?: number
  /** Memory the program may grow to. */
  readonly maxBytes: number
}

const MIB = 1024 * 1024

/** Wasm pages are 64 KiB; wasm-ld rejects memory sizes that are not whole pages. */
const WASM_PAGE_BYTES = 65_536

/** What test programs link with when their recipe sets no `testMemory`. */
export const DEFAULT_TEST_MEMORY: TestProgramMemory = { maxBytes: PROGRAM_MAX_MEMORY_BYTES }

/**
 * For threaded upstream tests that need more than DEFAULT_TEST_MEMORY: a 2 GiB maximum, with the
 * smallest initial memory (one page past the threaded default) that makes the runtime keep it.
 */
export const LARGE_TEST_MEMORY = {
  initialBytes: (THREAD_DEFAULT_MEMORY_PAGES + 1) * WASM_PAGE_BYTES,
  maxBytes: 2048 * MIB,
} as const satisfies TestProgramMemory

/**
 * For tests that allocate while their threads exit. Bun 1.4.4 and 1.4.5 segfault when a program
 * grows a shared memory while a Worker that uses it is torn down; memory that starts at the
 * default maximum never grows. Pages are committed only when touched.
 */
export const FULL_TEST_MEMORY = {
  initialBytes: PROGRAM_MAX_MEMORY_BYTES,
  maxBytes: PROGRAM_MAX_MEMORY_BYTES,
} as const satisfies TestProgramMemory

/**
 * The memory `target`'s test programs link with. Refuses memory the runtime would not run as
 * declared, so a recipe cannot silently get less than it asked for.
 */
export function admittedTestMemory(
  memory: TestProgramMemory | undefined,
  target: WasiTarget,
): TestProgramMemory {
  const chosen = memory ?? DEFAULT_TEST_MEMORY
  const initial = chosen.initialBytes ?? 0
  const sizes = [chosen.maxBytes].concat(chosen.initialBytes ?? [])
  for (const bytes of sizes) {
    assert.ok(bytes > 0 && bytes % WASM_PAGE_BYTES === 0, `Test memory ${bytes} is not whole pages`)
  }
  assert.ok(initial <= chosen.maxBytes, "Initial test memory exceeds its maximum")
  if (target !== WASI_THREADS_TARGET) {
    assert.ok(
      chosen.maxBytes <= PROGRAM_MAX_MEMORY_BYTES,
      `${target} test programs define an unshared memory, capped at ${PROGRAM_MAX_MEMORY_BYTES} bytes`,
    )
    return chosen
  }
  const maximumPages = chosen.maxBytes / WASM_PAGE_BYTES
  const admitted = admittedMaximumPages(initial / WASM_PAGE_BYTES, maximumPages, true)
  assert.equal(
    admitted,
    maximumPages,
    `Requested ${maximumPages} shared pages, runtime admits ${admitted ?? "none"} (threaded default ${THREAD_DEFAULT_MEMORY_PAGES}, ceiling ${SHARED_MEMORY_MAX_PAGES})`,
  )
  return chosen
}
