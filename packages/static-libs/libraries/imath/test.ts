import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"
import { IMATH_TESTS } from "./recipe.ts"

export default (async ({ run }) => {
  const halfC = await run("ImathHalfCTest", [])
  assert.equal(halfC.code, 0, `ImathHalfCTest: ${halfC.stderr}`)
  for (const name of IMATH_TESTS) {
    const result = await run("ImathTest", [name])
    assert.equal(result.code, 0, `ImathTest ${name}: ${result.stderr}`)
  }
}) satisfies LibraryTest
