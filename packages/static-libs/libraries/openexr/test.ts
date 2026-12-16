import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"
import { OPENEXR_CORE_TESTS, OPENEXR_TESTS, OPENEXR_UTIL_TESTS } from "./recipe.ts"

/** The upstream test programs write their scratch files under /var/tmp, as on any POSIX host. */
const SCRATCH_DIRECTORY = "/var/tmp"

export default (async ({ runtime, run }) => {
  await runtime.filesystem.mkdirp(SCRATCH_DIRECTORY)
  const iex = await run("IexTest", [])
  assert.equal(iex.code, 0, `IexTest: ${iex.stderr}`)
  const suites: readonly (readonly [string, readonly string[]])[] = [
    ["OpenEXRCoreTest", OPENEXR_CORE_TESTS],
    ["OpenEXRTest", OPENEXR_TESTS],
    ["OpenEXRUtilTest", OPENEXR_UTIL_TESTS],
  ]
  for (const [program, cases] of suites) {
    for (const name of cases) {
      const result = await run(program, [name])
      assert.equal(result.code, 0, `${program} ${name}: ${result.stderr}`)
    }
  }
}) satisfies LibraryTest
