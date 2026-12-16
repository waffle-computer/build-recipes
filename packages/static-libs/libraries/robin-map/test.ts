import assert from "node:assert/strict"
import { CONSUMER_PROGRAM, type LibraryTest } from "../../scripts/recipe.ts"

const decoder = new TextDecoder()

export default (async ({ run }) => {
  const result = await run(CONSUMER_PROGRAM, [])
  assert.equal(result.code, 0, `${CONSUMER_PROGRAM}: ${result.stderr}`)
  assert.match(decoder.decode(result.stdout), /^map=\d+ set=\d+\n$/)
}) satisfies LibraryTest
