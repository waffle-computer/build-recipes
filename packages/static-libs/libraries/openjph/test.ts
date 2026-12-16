import assert from "node:assert/strict"
import type { LibraryTest, LibraryTestContext } from "../../scripts/recipe.ts"

const WIDTH = 97
const HEIGHT = 61
const MAX_8_BIT = 255
const MAX_16_BIT = 65535

/** A binary PNM image (P5 gray or P6 RGB) with a deterministic gradient-and-noise pattern. */
function pnm(channels: 1 | 3, maxValue: number): Uint8Array {
  const magic = channels === 1 ? "P5" : "P6"
  const header = new TextEncoder().encode(`${magic}\n${WIDTH} ${HEIGHT}\n${maxValue}\n`)
  const bytesPerSample = maxValue > MAX_8_BIT ? 2 : 1
  const pixels = new Uint8Array(WIDTH * HEIGHT * channels * bytesPerSample)
  const view = new DataView(pixels.buffer)
  let seed = 0x2545f491
  for (let index = 0; index < WIDTH * HEIGHT * channels; index += 1) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    const x = Math.floor(index / channels) % WIDTH
    const value = ((x * maxValue) / WIDTH + (seed >>> 24)) % (maxValue + 1)
    if (bytesPerSample === 1) pixels[index] = value
    else view.setUint16(index * 2, value)
  }
  const image = new Uint8Array(header.length + pixels.length)
  image.set(header)
  image.set(pixels, header.length)
  return image
}

interface RoundTrip {
  readonly name: string
  readonly image: Uint8Array
  readonly extension: "pgm" | "ppm"
  readonly options: readonly string[]
}

const ROUND_TRIPS: readonly RoundTrip[] = [
  { name: "gray8", image: pnm(1, MAX_8_BIT), extension: "pgm", options: [] },
  { name: "rgb8", image: pnm(3, MAX_8_BIT), extension: "ppm", options: [] },
  { name: "rgb16", image: pnm(3, MAX_16_BIT), extension: "ppm", options: [] },
  {
    name: "rgb8-tiled",
    image: pnm(3, MAX_8_BIT),
    extension: "ppm",
    options: ["-tile_size", "{32,32}"],
  },
  {
    name: "rgb8-rpcl",
    image: pnm(3, MAX_8_BIT),
    extension: "ppm",
    options: ["-prog_order", "RPCL"],
  },
]

async function roundTrip(context: LibraryTestContext, test: RoundTrip): Promise<void> {
  const input = `${test.name}.${test.extension}`
  const codestream = `${test.name}.j2c`
  const output = `${test.name}-out.${test.extension}`
  await context.runtime.filesystem.writeFile(`${context.directory}/${input}`, test.image)
  const compress = await context.run(
    "ojph_compress",
    ["-i", input, "-o", codestream, "-reversible", "true"].concat(test.options),
  )
  assert.equal(compress.code, 0, `ojph_compress ${test.name}: ${compress.stderr}`)
  const expand = await context.run("ojph_expand", ["-i", codestream, "-o", output])
  assert.equal(expand.code, 0, `ojph_expand ${test.name}: ${expand.stderr}`)
  const restored = await context.runtime.filesystem.readFile(`${context.directory}/${output}`)
  assert.deepEqual(restored, test.image, `${test.name} reversible HTJ2K round trip is lossless`)
}

/** Reversible HTJ2K compression through the upstream command-line codecs must be lossless. */
export default (async (context) => {
  for (const test of ROUND_TRIPS) await roundTrip(context, test)
}) satisfies LibraryTest
