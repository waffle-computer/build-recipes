import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"
import recipe from "./recipe.ts"

export default (async ({ run }) => {
  for (const program of Object.keys(recipe.testPrograms)) {
    const result = await run(program, [])
    assert.equal(result.code, 0, `${program}: ${result.stderr}`)
  }
}) satisfies LibraryTest
