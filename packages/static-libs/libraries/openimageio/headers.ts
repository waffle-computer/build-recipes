/** Files that say how large their image is, but hold little or none of it. */
import { runLengthHeaders } from "./bitmap.ts"
import { interlacedPngFile } from "./png.ts"
import { ddsHeader } from "./test-images.ts"

/** Most readers refuse an image more than 10,000 times as large as its file. */
const PADDED_BYTES = 2 ** 21

function padded(header: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(PADDED_BYTES)
  bytes.set(header)
  return bytes
}

/** A Radiance HDR file, which stores RGB floats. */
export function radianceFile(width: number, height: number): Uint8Array {
  const header = `#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`
  return padded(Buffer.from(header, "latin1"))
}

/** A BMP file with a palette and run-length compression. */
export const emptyBitmap = (width: number, height: number): Uint8Array =>
  padded(runLengthHeaders({ width, height }))

/** A DDS texture with 32-bit pixels. */
export const emptyDds = (width: number, height: number): Uint8Array =>
  padded(ddsHeader(width, height))

/** An interlaced PNG file with 32-bit pixels. */
export const emptyInterlacedPng = (width: number, height: number): Uint8Array =>
  padded(interlacedPngFile(width, height, new Uint8Array(1)))

const PSB_VERSION = 2
const PSB_COLOR_MODE_MULTICHANNEL = 7

/** The header of a PSB file with 32-bit channels, uncompressed, and empty sections after it. */
export function multichannelPsb(width: number, height: number, channels: number): Uint8Array {
  const bytes = new Uint8Array(PADDED_BYTES)
  bytes.set(Buffer.from("8BPS", "latin1"))
  const view = new DataView(bytes.buffer)
  view.setUint16(4, PSB_VERSION)
  view.setUint16(12, channels)
  view.setUint32(14, height)
  view.setUint32(18, width)
  view.setUint16(22, 32) // bits per channel
  view.setUint16(24, PSB_COLOR_MODE_MULTICHANNEL)
  return bytes
}
