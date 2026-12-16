import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"

const INPUT = new TextEncoder().encode("zstd frames on waffle\n".repeat(65_536))

/** The unit-test phase, then a short randomized fuzz phase. */
const ZSTREAMTEST_ARGS = ["-i64", "-s1", "--no-big-tests"]

/**
 * `-t1` skips the unit-test phase. Its COVER dictBuilder test (117) fails with "Allocation error"
 * because `pthread_create` returns EAGAIN: the kernel holds a joined thread's slot until the
 * thread retires, so the threads from earlier tests exhaust the process's slots.
 */
const FUZZER_ARGS = ["-t1", "-i64", "-s1", "--no-big-tests"]

/** Level 15 keeps the two worker contexts small; level 19 reserves ~100 MiB each. */
const MULTITHREADED_COMPRESS_ARGS = ["-q", "-c", "-T2", "-15"]

export default (async ({ run }) => {
  const fuzzer = await run("fuzzer", FUZZER_ARGS)
  assert.equal(fuzzer.code, 0, `fuzzer: ${fuzzer.stderr}`)
  const zstreamtest = await run("zstreamtest", ZSTREAMTEST_ARGS)
  assert.equal(zstreamtest.code, 0, `zstreamtest: ${zstreamtest.stderr}`)
  const compressed = await run("zstd", MULTITHREADED_COMPRESS_ARGS, { stdin: INPUT })
  assert.equal(compressed.code, 0, compressed.stderr)
  assert.ok(compressed.stdout.length < INPUT.length / 100, "zstd -T2 compresses repetitive text")
  const restored = await run("zstd", ["-q", "-d", "-c"], { stdin: compressed.stdout })
  assert.equal(restored.code, 0, restored.stderr)
  assert.deepEqual(restored.stdout, INPUT)
}) satisfies LibraryTest
