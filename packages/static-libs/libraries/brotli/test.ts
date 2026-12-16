import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"

/** Mirrors upstream's CTest matrix: run-roundtrip-test.cmake and run-compatibility-test.cmake. */
const ROUNDTRIP_INPUTS = ["encode.c", "dictionary.h", "decode.c"]
const QUALITIES = ["1", "6", "9", "11"]
const COMPATIBILITY_INPUTS = ["empty", "ukkonooa"]

export default (async ({ run, runtime, directory }) => {
  const read = (name: string) => runtime.filesystem.readFile(`${directory}/${name}`)
  for (const input of ROUNDTRIP_INPUTS) {
    for (const quality of QUALITIES) {
      const packed = `${input}.${quality}.br`
      const compress = await run("brotli", [
        "--force",
        `--quality=${quality}`,
        input,
        `--output=${packed}`,
      ])
      assert.equal(compress.code, 0, `${input} q${quality}: ${compress.stderr}`)
      const unpacked = `${input}.${quality}.unbr`
      const decompress = await run("brotli", [
        "--force",
        "--decompress",
        packed,
        `--output=${unpacked}`,
      ])
      assert.equal(decompress.code, 0, `${input} q${quality}: ${decompress.stderr}`)
      assert.deepEqual(await read(unpacked), await read(input), `${input} q${quality} round trip`)
    }
  }
  for (const input of COMPATIBILITY_INPUTS) {
    const output = `${input}.unbr`
    const result = await run("brotli", [
      "--force",
      "--decompress",
      `${input}.compressed`,
      `--output=${output}`,
    ])
    assert.equal(result.code, 0, `${input}: ${result.stderr}`)
    assert.deepEqual(await read(output), await read(input), `${input} compatibility`)
  }
}) satisfies LibraryTest
