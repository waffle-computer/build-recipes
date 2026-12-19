/** What reading takes in memory, and what happens when there is not enough. */
import assert from "node:assert/strict"
import type { LibraryTestContext } from "../../scripts/recipe.ts"
import type { Consumer } from "./run-consumer.ts"
import { psbWithLargeLayers, psbWithTooLargeLayer } from "./photoshop.ts"
import { oneStripTiff, oneTileTiff, radianceFile, runLengthBitmap } from "./headers.ts"
import { GENERATED, IMAGES, readerArguments } from "./stored-images.ts"
import type { Sample } from "./test-images.ts"

const LARGE_SIZE = 8192
const MEBIBYTE = 2 ** 20
/** These readers decode the whole image into memory of their own before they copy it. */
const WHOLE_IMAGE_READERS: ReadonlySet<string> = new Set(["openexr", "targa", "dds"])
/** The layers in the 16-bit file are what it tests. Its size says nothing new. */
const SMALL_ONLY: ReadonlySet<string> = new Set(["image-16.psd"])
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

/** Blender's limit on the size of an image, instead of the memory there is. */
const BLENDER_IMAGE_LIMIT = `--limits:imagesize_MB=${80 * 1024}`

/** Files that Blender's limit lets through, and the error each must give. */
const IMPOSSIBLE_FILES = [
  {
    format: "bmp",
    bytes: runLengthBitmap(2 ** 16, 2 ** 16),
    error: /Cannot allocate enough memory for 65536x65536 image/,
  },
  // All its channels are read before four are kept. They need 4 GiB and 4 MiB.
  { format: "tiff", bytes: oneStripTiff(8192, 8200, 64), error: /could not allocate a buffer/ },
  { format: "tiff", bytes: oneTileTiff(16, 2 ** 15, 4), error: /too large for this platform/ },
]

/** Sizes that a 32-bit size_t would cut to a small number, or to zero, are errors. */
export async function checkImpossibleSizes(
  { runtime, directory }: LibraryTestContext,
  consume: Consumer,
): Promise<void> {
  const { filesystem } = runtime
  // As RGB floats its pixels need 4 GiB and 14,232,704 bytes.
  await filesystem.writeFile(`${directory}/impossible.hdr`, radianceFile(19_000, 18_900))
  await consume(BLENDER_IMAGE_LIMIT, "impossible-sizes", "hdr", "impossible.hdr")
  for (const { format, bytes, error } of IMPOSSIBLE_FILES) {
    await filesystem.writeFile(`${directory}/impossible`, bytes)
    const lines = await consume(BLENDER_IMAGE_LIMIT, "read-colors", format, "impossible")
    assert.match(lines.join("\n"), error)
  }
  await filesystem.writeFile(`${directory}/impossible.psb`, psbWithTooLargeLayer())
  const [line = ""] = await consume("read-rows", "psd", "impossible.psb", "5000")
  assert.match(line, /^error 1 Unable to allocate 4296015872 bytes/)
}
