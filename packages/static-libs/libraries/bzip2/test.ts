import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"

/** The Makefile's `test` rule: each sample with the options upstream (de)compresses it with. */
const SAMPLES = [
  { name: "sample1", compress: "-1", decompress: "-d" },
  { name: "sample2", compress: "-2", decompress: "-d" },
  { name: "sample3", compress: "-3", decompress: "-ds" },
]

export default (async ({ run, runtime, directory }) => {
  const sample = async (file: string) => {
    const bytes = await runtime.filesystem.readFile(`${directory}/${file}`)
    assert.ok(bytes, `${file} is missing`)
    return bytes
  }
  const filter = async (option: string, input: Uint8Array) => {
    const result = await run("bzip2", [option], { stdin: input })
    assert.equal(result.code, 0, `bzip2 ${option}: ${result.stderr}`)
    return result.stdout
  }
  for (const { name, compress, decompress } of SAMPLES) {
    const plain = await sample(`${name}.ref`)
    const packed = await sample(`${name}.bz2`)
    assert.deepEqual(
      await filter(compress, plain),
      packed,
      `${name} compresses to upstream's bytes`,
    )
    assert.deepEqual(await filter(decompress, packed), plain, `${name} decompresses`)
  }
}) satisfies LibraryTest
