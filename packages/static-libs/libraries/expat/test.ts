import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"
import { EXPAT_TESTS } from "./recipe.ts"

const FAILURE = /^FAIL \[[^\]]*\]: (\S+) /gm
const SUMMARY = /^\d+%: Checks: (\d+), Failed: (\d+)$/m
const decoder = new TextDecoder()

export default (async ({ run }) => {
  for (const program of EXPAT_TESTS) {
    const result = await run(program, [])
    const stdout = decoder.decode(result.stdout)
    const failed = Array.from(stdout.matchAll(FAILURE), (match) => match[1])
    assert.deepEqual(failed, [], `${program}: ${stdout}${result.stderr}`)
    assert.equal(result.code, 0, `${program}: ${stdout}${result.stderr}`)
    const summary = SUMMARY.exec(stdout)
    assert.ok(summary, `${program} printed no summary`)
    assert.ok(Number(summary[1]) > 0, `${program} ran no checks`)
    assert.equal(Number(summary[2]), 0, `${program} failure count`)
  }
}) satisfies LibraryTest
