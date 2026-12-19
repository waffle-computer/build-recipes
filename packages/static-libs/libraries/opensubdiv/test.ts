import assert from "node:assert/strict"
import { CONSUMER_PROGRAM, type LibraryTest } from "../../scripts/recipe.ts"
import { BFR_EVALUATE_RUNS } from "./recipe.ts"

const decoder = new TextDecoder()

export default (async ({ run }) => {
  const far = await run("far_regression", [])
  assert.equal(far.code, 0, `far_regression: ${decoder.decode(far.stdout)}${far.stderr}`)
  assert.match(decoder.decode(far.stdout), /All tests passed\./)
  for (const args of BFR_EVALUATE_RUNS) {
    const result = await run("bfr_evaluate", args)
    assert.equal(result.code, 0, `bfr_evaluate ${args.join(" ")}: ${result.stderr}`)
  }
  // The consumer evaluates the same stencils with the serial and TBB backends and compares them.
  const consumer = await run(CONSUMER_PROGRAM, [])
  assert.equal(consumer.code, 0, `${CONSUMER_PROGRAM}: ${consumer.stderr}`)
  assert.match(decoder.decode(consumer.stdout), /^faces=6144 vertices=\d+\n$/)
}) satisfies LibraryTest
