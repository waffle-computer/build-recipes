import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"

const decoder = new TextDecoder()

export default (async ({ run }) => {
  const result = await run("check", [])
  const stdout = decoder.decode(result.stdout)
  assert.equal(result.code, 0, `check: ${stdout}${result.stderr}`)
  assert.match(stdout, /^Success: \d+ tests passed\.$/m)
}) satisfies LibraryTest
