/** What reading takes in memory, and what happens when there is not enough. */
import assert from "node:assert/strict"
import type { LibraryTestContext } from "../../scripts/recipe.ts"
import type { Consumer } from "./run-consumer.ts"
import { psbWithLargeLayers, psbWithTooLargeLayer } from "./photoshop.ts"
import {
  emptyBitmap,
  emptyDds,
  emptyInterlacedPng,
  multichannelPsb,
  radianceFile,
} from "./headers.ts"
import { GENERATED, HEIGHT, IMAGES, readerArguments, testPattern, WIDTH } from "./stored-images.ts"
import { ddsImage, type Sample } from "./test-images.ts"

const LARGE_SIZE = 8192
const MEBIBYTE = 2 ** 20
/** These readers decode the whole image into memory of their own before they copy it. */
const WHOLE_IMAGE_READERS: ReadonlySet<string> = new Set(["openexr", "targa", "dds"])
/**
 * These have small copies only. The 16-bit file is there for its layers. The other two are read whole
 * into memory, and checkImpossibleSizes covers one that does not fit.
 */
const SMALL_ONLY: ReadonlySet<string> = new Set([
  "image-16.psd",
  "image-interlaced.png",
  "image-rle.bmp",
])
/** These read a part of at most 64 MiB at a time: TIFF its compressed strips, HDR its floats. */
const PARTIAL_READERS: ReadonlySet<string> = new Set(["tiff", "hdr"])
const READ_PART_BYTES = 64 * MEBIBYTE
/**
 * What else reading a large image may take. A native build of this version, reading the same files
 * on 1 to 16 threads, needs at most 10 MB more than the pixels and the buffers above (OpenEXR needs
 * the most). The rest is for a heap that never shrinks, whose size varies with how the threads run.
 */
const READ_OVERHEAD_BYTES = (10 + 32) * MEBIBYTE

function readBufferBytes(format: string, pixelBytes: number): number {
  if (WHOLE_IMAGE_READERS.has(format)) return pixelBytes
  return PARTIAL_READERS.has(format) ? READ_PART_BYTES : 0
}

function checkReadMemory(format: string, line: string): void {
  const [pixels = 0, before = 0, peak = 0] = line.split(" ").slice(2).map(Number)
  assert.ok(pixels >= LARGE_SIZE * LARGE_SIZE * 3, line)
  const expected = pixels + readBufferBytes(format, pixels)
  assert.ok(peak - before - expected <= READ_OVERHEAD_BYTES, line)
}

/** Reading a large image takes the memory of its pixels, its reader's buffers and a fixed amount. */
export async function checkLargeImages(
  context: LibraryTestContext,
  consume: Consumer,
): Promise<void> {
  const { filesystem } = context.runtime
  for (const { format, file: small } of IMAGES) {
    if (SMALL_ONLY.has(small)) continue
    const file = `large-${small}`
    const path = `${context.directory}/${file}`
    const image = GENERATED[small]
    if (image) {
      const sample: Sample = (x, y, channel) => (x + y + channel) % 256
      await filesystem.writeFile(path, image({ width: LARGE_SIZE, height: LARGE_SIZE, sample }))
    } else {
      await consume("write-large", format, file, String(LARGE_SIZE))
    }
    for (const options of readerArguments(format)) {
      const [line = ""] = await consume(...options, "read-large", format, file)
      checkReadMemory(format, line)
    }
    await filesystem.remove(path)
  }
}

const LARGE_LAYERS = 12
const LARGE_LAYER_BYTES = 3 * LARGE_SIZE ** 2

/** The layers need 2.4 GB together, more than the program can have, so it must free each one. */
export async function checkLargeLayers(
  { runtime, directory }: LibraryTestContext,
  consume: Consumer,
): Promise<void> {
  const { filesystem } = runtime
  const file = "large-layers.psb"
  await filesystem.writeFile(`${directory}/${file}`, psbWithLargeLayers(LARGE_LAYERS, LARGE_SIZE))
  const lines = await consume("read-rows", "psd", file, String(LARGE_SIZE - 1))
  await filesystem.remove(`${directory}/${file}`)
  const memory = lines.pop() ?? ""
  const layers = Array.from({ length: LARGE_LAYERS }, (_, index) => `row ${index + 1} ${index + 1}`)
  assert.deepEqual(lines, layers)
  const [before = 0, peak = 0] = memory.split(" ").slice(1).map(Number)
  assert.ok(peak - before - LARGE_LAYER_BYTES <= READ_OVERHEAD_BYTES, memory)
}

/** Raise the limit so the tests reach the allocation checks in the individual readers. */
const RAISED_IMAGE_LIMIT = `--limits:imagesize_MB=${80 * 1024}`

/** Files that the raised limit lets through, and the error each must give. */
const IMPOSSIBLE_FILES = [
  {
    format: "bmp",
    bytes: emptyBitmap(2 ** 16, 2 ** 16),
    error: /Cannot allocate enough memory for 65536x65536 image/,
  },
  {
    format: "dds",
    bytes: emptyDds(2 ** 15, 2 ** 15),
    error: /Cannot allocate enough memory for 4294967296 bytes/,
  },
  {
    format: "png",
    bytes: emptyInterlacedPng(2 ** 16, 2 ** 16),
    error: /Cannot allocate enough memory for 65536x65536 image/,
  },
  // All the channels are read before four are kept. They need 4 GiB and 2,965,504 bytes. The reader
  // first seeks to where they would end, and Waffle's largest file has 4 GiB and 4,222,976 bytes.
  { format: "psd", bytes: multichannelPsb(299_800, 64, 56), error: /could not allocate a buffer/ },
]

const TILE_SIZE = 8192
/** Less than a tile, so that one fits in memory. */
const TILE_ROW_HEIGHT = 6144

/** With the cache's `autotile` option, reading one tile allocates every tile beside it too. */
async function checkTileRows(
  { runtime, directory }: Pick<LibraryTestContext, "runtime" | "directory">,
  consume: Consumer,
): Promise<void> {
  const { filesystem } = runtime
  const small = ddsImage({ width: WIDTH, height: HEIGHT, sample: testPattern })
  await filesystem.writeFile(`${directory}/rows.dds`, small)
  assert.deepEqual(await consume("read-tile", "dds", "rows.dds", "64"), ["read"])
  await filesystem.writeFile(`${directory}/short.hdr`, radianceFile(4096, 1024))
  await consume("tile-cache", "hdr", "short.hdr")
  // A tile needs 604 MB, and the row of eight needs 4 GiB and 536,870,912 bytes.
  await filesystem.writeFile(`${directory}/rows.hdr`, radianceFile(65_535, TILE_ROW_HEIGHT))
  const tile = [RAISED_IMAGE_LIMIT, "read-tile", "hdr", "rows.hdr", String(TILE_SIZE)]
  const [line = ""] = await consume(...tile)
  assert.match(line, /^error Unable to allocate 4831838208 bytes for a row of tiles/)
}

/** Sizes that a 32-bit size_t would cut to a small number, or to zero, are errors. */
export async function checkImpossibleSizes(
  { runtime, directory }: LibraryTestContext,
  consume: Consumer,
): Promise<void> {
  const { filesystem } = runtime
  // As RGB floats its pixels need 4 GiB and 14,232,704 bytes.
  await filesystem.writeFile(`${directory}/impossible.hdr`, radianceFile(19_000, 18_900))
  await consume(RAISED_IMAGE_LIMIT, "impossible-sizes", "hdr", "impossible.hdr")
  await checkTileRows({ runtime, directory }, consume)
  for (const { format, bytes, error } of IMPOSSIBLE_FILES) {
    await filesystem.writeFile(`${directory}/impossible`, bytes)
    const lines = await consume(RAISED_IMAGE_LIMIT, "read-colors", format, "impossible")
    assert.match(lines.join("\n"), error)
  }
  await filesystem.writeFile(`${directory}/impossible.psb`, psbWithTooLargeLayer())
  const [line = ""] = await consume("read-rows", "psd", "impossible.psb", "5000")
  assert.match(line, /^error 1 Unable to allocate 4296015872 bytes/)
}
