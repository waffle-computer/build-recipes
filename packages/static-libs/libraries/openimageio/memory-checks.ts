/** What reading takes in memory, and what happens when there is not enough. */
import assert from "node:assert/strict"
import type { LibraryTestContext } from "../../scripts/recipe.ts"
import type { Consumer } from "./run-consumer.ts"
import { psbWithLargeLayers, psbWithTooLargeLayer } from "./photoshop.ts"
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

/** A reader refuses an image more than 10,000 times as large as its file. */
const IMPOSSIBLE_FILE_BYTES = 2 * MEBIBYTE
/** Blender's limit on the size of an image, instead of the memory there is. */
const BLENDER_IMAGE_LIMIT = `--limits:imagesize_MB=${80 * 1024}`

/** The start of a file whose pixels, as RGB floats, need 4 GiB and 14,232,704 bytes. */
function impossibleRadianceFile(): Uint8Array {
  const bytes = new Uint8Array(IMPOSSIBLE_FILE_BYTES)
  bytes.set(Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 18900 +X 19000\n", "latin1"))
  return bytes
}

const BMP_PALETTE_RUN_LENGTH = 1

/** The start of a compressed file whose pixels, one byte each, need exactly 4 GiB. */
function impossibleBitmapFile(): Uint8Array {
  const bytes = new Uint8Array(IMPOSSIBLE_FILE_BYTES)
  bytes.set(Buffer.from("BM", "latin1"))
  const view = new DataView(bytes.buffer)
  view.setUint32(14, 40, true) // the size of the header that starts here
  view.setInt32(18, 2 ** 16, true)
  view.setInt32(22, 2 ** 16, true)
  view.setUint16(28, 8, true) // bits per pixel
  view.setUint32(30, BMP_PALETTE_RUN_LENGTH, true)
  return bytes
}

/** Sizes that a 32-bit size_t would cut to a small number, or to zero, are errors. */
export async function checkImpossibleSizes(
  { runtime, directory }: LibraryTestContext,
  consume: Consumer,
): Promise<void> {
  const { filesystem } = runtime
  await filesystem.writeFile(`${directory}/impossible.hdr`, impossibleRadianceFile())
  await consume(BLENDER_IMAGE_LIMIT, "impossible-sizes", "hdr", "impossible.hdr")
  await filesystem.writeFile(`${directory}/impossible.bmp`, impossibleBitmapFile())
  const [bitmap = ""] = await consume(
    BLENDER_IMAGE_LIMIT,
    "read-rows",
    "bmp",
    "impossible.bmp",
    "0",
  )
  assert.match(bitmap, /Cannot allocate enough memory for 65536x65536 image/)
  await filesystem.writeFile(`${directory}/impossible.psb`, psbWithTooLargeLayer())
  const [line = ""] = await consume("read-rows", "psd", "impossible.psb", "5000")
  assert.match(line, /^error 1 Unable to allocate 4296015872 bytes/)
}
