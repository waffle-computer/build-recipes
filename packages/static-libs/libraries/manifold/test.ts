import assert from "node:assert/strict"
import { CONSUMER_PROGRAM, type LibraryTest } from "../../scripts/recipe.ts"

export default (async ({ run }) => {
  const result = await run(CONSUMER_PROGRAM, [])
  assert.equal(result.code, 0, `${CONSUMER_PROGRAM}: ${result.stderr}`)
  assert.match(
    new TextDecoder().decode(result.stdout),
    /^cube=0\.5 dense=\d+ worker=ok open=rejected\n$/,
  )
}) satisfies LibraryTest
