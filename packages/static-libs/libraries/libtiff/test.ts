import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"
import { SIMPLE_TESTS } from "./recipe.ts"

/** Each upstream simple test exits 0; raw_decode reads images/ relative to the working directory. */
export default (async ({ run, runtime, directory }) => {
  for (const program of SIMPLE_TESTS) {
    const result = await run(program, [])
    assert.equal(result.code, 0, `${program}: ${result.stderr}`)
  }

  const fax = "fax.tiff"
  const converted = await run("tiffcp", ["-c", "g3", "images/miniswhite-1c-1b.tiff", fax])
  assert.equal(converted.code, 0, converted.stderr)
  const info = await run("tiffinfo", ["-D", fax])
  assert.equal(info.code, 0, info.stderr)
  const stdin = await runtime.filesystem.readFile(`${directory}/${fax}`)
  const ps = await run("fax2ps", [], { stdin })
  assert.equal(ps.code, 0, ps.stderr)
  assert.match(new TextDecoder().decode(ps.stdout), /^%%Pages: 1$/m, ps.stderr)
}) satisfies LibraryTest
