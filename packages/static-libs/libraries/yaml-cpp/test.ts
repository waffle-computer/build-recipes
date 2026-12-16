import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"

export default (async ({ run }) => {
  const result = await run("yaml-cpp-tests", [])
  assert.equal(result.code, 0, `yaml-cpp-tests: ${result.stderr}`)
}) satisfies LibraryTest
