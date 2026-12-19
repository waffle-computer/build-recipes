/** Interlaced PNG files, which OpenImageIO reads but does not write. */
import { crc32, deflateSync } from "node:zlib"
import type { TestImage } from "./test-images.ts"

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const COLOR_TYPE_RGBA = 6
const CHANNELS = 4
const INTERLACE_ADAM7 = 1
const FILTER_NONE = 0

/** The pixels of each Adam7 pass: where they start, and how far apart they are. */
const PASSES = [
  { x: 0, y: 0, stepX: 8, stepY: 8 },
  { x: 4, y: 0, stepX: 8, stepY: 8 },
  { x: 0, y: 4, stepX: 4, stepY: 8 },
  { x: 2, y: 0, stepX: 4, stepY: 4 },
  { x: 0, y: 2, stepX: 2, stepY: 4 },
  { x: 1, y: 0, stepX: 2, stepY: 2 },
  { x: 0, y: 1, stepX: 1, stepY: 2 },
] as const

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data])
  const bytes = Buffer.alloc(body.length + 8)
  bytes.writeUInt32BE(data.length, 0)
  bytes.set(body, 4)
  bytes.writeUInt32BE(crc32(body), body.length + 4)
  return bytes
}

/** An interlaced RGBA file of this size, whatever its rows hold. */
export function interlacedPngFile(width: number, height: number, rows: Uint8Array): Uint8Array {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, COLOR_TYPE_RGBA, 0, 0, INTERLACE_ADAM7], 8)
  const pixels = chunk("IDAT", deflateSync(rows))
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), pixels, chunk("IEND", Buffer.alloc(0))])
}

function passRow(image: TestImage, pass: (typeof PASSES)[number], y: number): number[] {
  const row: number[] = [FILTER_NONE]
  for (let x = pass.x; x < image.width; x += pass.stepX) {
    for (let channel = 0; channel < CHANNELS; channel++) row.push(image.sample(x, y, channel))
  }
  return row
}

/** An interlaced 8-bit RGBA image. */
export function interlacedPng(image: TestImage): Uint8Array {
  const rows: number[][] = []
  for (const pass of PASSES) {
    for (let y = pass.y; y < image.height; y += pass.stepY) rows.push(passRow(image, pass, y))
  }
  return interlacedPngFile(image.width, image.height, Buffer.from(rows.flat()))
}
