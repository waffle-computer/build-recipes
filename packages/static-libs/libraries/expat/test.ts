import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"
import { EXPAT_TESTS } from "./recipe.ts"

/**
 * test_buffer_can_grow_to_max asks XML_GetBuffer for a 1 GiB buffer, four times the runtime's
 * 256 MiB per-program limit. runtests has no test filter, so the run must fail in exactly that
 * test (once per chunk size and deferral mode) and nowhere else.
 */
const MEMORY_LIMITED_TEST = "test_buffer_can_grow_to_max"
const FAILURE = /^FAIL \[[^\]]*\]: (\S+) /gm
const SUMMARY = /^\d+%: Checks: (\d+), Failed: (\d+)$/m
const decoder = new TextDecoder()

export default (async ({ run }) => {
  for (const program of EXPAT_TESTS) {
    const result = await run(program, [])
    const stdout = decoder.decode(result.stdout)
    const failed = new Set(Array.from(stdout.matchAll(FAILURE), (match) => match[1]))
    assert.deepEqual([...failed], [MEMORY_LIMITED_TEST], `${program}: ${stdout}${result.stderr}`)
    const summary = SUMMARY.exec(stdout)
    assert.ok(summary, `${program} printed no summary`)
    assert.ok(Number(summary[1]) > 0, `${program} ran no checks`)
    const failures = Array.from(stdout.matchAll(FAILURE)).length
    assert.equal(Number(summary[2]), failures, `${program} failure count`)
  }
}) satisfies LibraryTest
