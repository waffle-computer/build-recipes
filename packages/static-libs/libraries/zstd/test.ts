import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"

const INPUT = new TextEncoder().encode("zstd frames on waffle\n".repeat(65_536))

/**
 * The upstream unit-test phase of `fuzzer` and `zstreamtest` needs well over 1 GiB even with
 * `--no-big-tests`, above the runtime's 256 MiB per-program admission limit. `-t1` starts at the
 * randomized fuzz phase, which exercises compression, streaming and dictionaries within ~140 MiB.
 */
const FUZZ_ARGS = ["-t1", "-i64", "-s1", "--no-big-tests"]

/** Level 15 keeps two worker contexts inside the 256 MiB limit; level 19 reserves ~100 MiB each. */
const MULTITHREADED_COMPRESS_ARGS = ["-q", "-c", "-T2", "-15"]

export default (async ({ run }) => {
  for (const program of ["fuzzer", "zstreamtest"]) {
    const result = await run(program, FUZZ_ARGS)
    assert.equal(result.code, 0, `${program}: ${result.stderr}`)
  }
  const compressed = await run("zstd", MULTITHREADED_COMPRESS_ARGS, { stdin: INPUT })
  assert.equal(compressed.code, 0, compressed.stderr)
  assert.ok(compressed.stdout.length < INPUT.length / 100, "zstd -T2 compresses repetitive text")
  const restored = await run("zstd", ["-q", "-d", "-c"], { stdin: compressed.stdout })
  assert.equal(restored.code, 0, restored.stderr)
  assert.deepEqual(restored.stdout, INPUT)
}) satisfies LibraryTest
