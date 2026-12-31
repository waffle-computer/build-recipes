import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"

const INPUT = new TextEncoder().encode("zstd frames on waffle\n".repeat(65_536))

/** `fuzzer` and `zstreamtest`: the unit-test phase, then a short randomized fuzz phase. */
const UNIT_AND_FUZZ_ARGS = ["-i64", "-s1", "--no-big-tests"]

/** Level 15 keeps the two worker contexts small; level 19 reserves ~100 MiB each. */
const MULTITHREADED_COMPRESS_ARGS = ["-q", "-c", "-T2", "-15"]

export default (async ({ run, target }) => {
  const threaded = target === WASI_THREADS_TARGET
  if (threaded) {
    const fuzzer = await run("fuzzer", UNIT_AND_FUZZ_ARGS)
    assert.equal(fuzzer.code, 0, `fuzzer: ${fuzzer.stderr}`)
    const zstreamtest = await run("zstreamtest", UNIT_AND_FUZZ_ARGS)
    assert.equal(zstreamtest.code, 0, `zstreamtest: ${zstreamtest.stderr}`)
  }
  const args = threaded ? MULTITHREADED_COMPRESS_ARGS : ["-q", "-c", "-15"]
  const compressed = await run("zstd", args, { stdin: INPUT })
  assert.equal(compressed.code, 0, compressed.stderr)
  assert.ok(compressed.stdout.length < INPUT.length / 100, "zstd compresses repetitive text")
  const restored = await run("zstd", ["-q", "-d", "-c"], { stdin: compressed.stdout })
  assert.equal(restored.code, 0, restored.stderr)
  assert.deepEqual(restored.stdout, INPUT)
}) satisfies LibraryTest
