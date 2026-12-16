import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"

export default (async ({ run }) => {
  const result = await run("pystring_test", [])
  assert.equal(result.code, 0, `pystring_test: ${result.stderr}`)
}) satisfies LibraryTest
