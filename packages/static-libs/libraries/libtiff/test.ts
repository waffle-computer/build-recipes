import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"
import { SIMPLE_TESTS } from "./recipe.ts"

/** Each upstream simple test exits 0; raw_decode reads images/ relative to the working directory. */
export default (async ({ run }) => {
  for (const program of SIMPLE_TESTS) {
    const result = await run(program, [])
    assert.equal(result.code, 0, `${program}: ${result.stderr}`)
  }
}) satisfies LibraryTest
