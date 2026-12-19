/** Run-length BMP files, which OpenImageIO reads but does not write. */
import type { TestImage } from "./test-images.ts"

const FILE_HEADER_BYTES = 14
const IMAGE_HEADER_BYTES = 40
const PALETTE_COLORS = 256
const PALETTE_COLOR_BYTES = 4
const HEADER_BYTES = FILE_HEADER_BYTES + IMAGE_HEADER_BYTES
const PALETTE_BYTES = PALETTE_COLORS * PALETTE_COLOR_BYTES
const RUN_LENGTH_8_BIT = 1
/** Where each channel's byte is in a palette color, which is BGR. */
const BGR_OFFSETS = [2, 1, 0] as const

/** What a zero means, by the byte after it. A larger byte counts the pixels that follow. */
const MARKER = { END_OF_LINE: 0, END_OF_IMAGE: 1 } as const
/** Pixels stored one way before the other is used. An even number needs no padding. */
const PART_PIXELS = 32
const SMALLEST_LITERAL_PART = 3

export interface BitmapSize {
  readonly width: number
  readonly height: number
}

/** The headers of a file with run-length compression and a palette. */
export function runLengthHeaders({ width, height }: BitmapSize): Uint8Array {
  const bytes = new Uint8Array(HEADER_BYTES)
  bytes.set(Buffer.from("BM", "latin1"))
  const view = new DataView(bytes.buffer)
  view.setUint32(10, HEADER_BYTES + PALETTE_BYTES, true) // where the pixels start
  view.setUint32(14, IMAGE_HEADER_BYTES, true)
  view.setInt32(18, width, true)
  view.setInt32(22, height, true)
  view.setUint16(26, 1, true) // planes
  view.setUint16(28, 8, true) // bits per pixel
  view.setUint32(30, RUN_LENGTH_8_BIT, true)
  view.setUint32(46, PALETTE_COLORS, true)
  return bytes
}

/** Literal pixels after their count, or a run for each pixel. */
function encodePart(pixels: readonly number[], literal: boolean): number[] {
  if (!literal || pixels.length < SMALLEST_LITERAL_PART)
    return pixels.flatMap((pixel) => [1, pixel])
  const padding = pixels.length % 2 === 0 ? [] : [0]
  return [0, pixels.length].concat(pixels, padding)
}

function encodeRow(pixels: readonly number[]): number[] {
  const parts = Math.ceil(pixels.length / PART_PIXELS)
  return Array.from({ length: parts }, (_, part) => {
    const start = part * PART_PIXELS
    return encodePart(pixels.slice(start, start + PART_PIXELS), part % 2 === 0)
  }).flat()
}

/** An RGB image in which the first channel decides the others, and so numbers the colors. */
export function runLengthBitmap({ width, height, sample }: TestImage): Uint8Array {
  const palette = new Uint8Array(PALETTE_BYTES)
  const body: number[] = []
  for (let y = height - 1; y >= 0; y--) {
    const row = Array.from({ length: width }, (_, x) => sample(x, y, 0))
    for (const [x, color] of row.entries()) {
      for (const [channel, offset] of BGR_OFFSETS.entries()) {
        palette[color * PALETTE_COLOR_BYTES + offset] = sample(x, y, channel)
      }
    }
    body.push(...encodeRow(row), 0, y === 0 ? MARKER.END_OF_IMAGE : MARKER.END_OF_LINE)
  }
  return Buffer.concat([runLengthHeaders({ width, height }), palette, Buffer.from(body)])
}
