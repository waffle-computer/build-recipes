import assert from "node:assert/strict"
import { CONSUMER_PROGRAM, type LibraryTest } from "../../scripts/recipe.ts"
import { EIGEN_TESTS } from "./recipe.ts"

/** A fixed seed keeps reruns identical; the repeat count stays at upstream's default. */
const UPSTREAM_ARGS = ["s1"]

const decoder = new TextDecoder()

export default (async ({ run }) => {
  for (const name of EIGEN_TESTS) {
    const result = await run(name, UPSTREAM_ARGS)
    assert.equal(result.code, 0, `${name}: ${result.stderr}`)
  }
  const consumer = await run(CONSUMER_PROGRAM, [])
  assert.equal(consumer.code, 0, `${CONSUMER_PROGRAM}: ${consumer.stderr}`)
  assert.match(decoder.decode(consumer.stdout), /^svd=ok eigen=ok\n$/)
}) satisfies LibraryTest
