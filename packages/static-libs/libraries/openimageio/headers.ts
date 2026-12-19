/** Files that say how large their image is, but hold little or none of it. */

/** Most readers refuse an image more than 10,000 times as large as its file. */
const PADDED_BYTES = 2 ** 21

/** A Radiance HDR file, which stores RGB floats. */
export function radianceFile(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(PADDED_BYTES)
  const header = `#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`
  bytes.set(Buffer.from(header, "latin1"))
  return bytes
}

const BMP_HEADER_BYTES = 40
const BMP_RUN_LENGTH_8_BIT = 1

/** A BMP file with a palette and run-length compression. */
export function runLengthBitmap(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(PADDED_BYTES)
  bytes.set(Buffer.from("BM", "latin1"))
  const view = new DataView(bytes.buffer)
  view.setUint32(14, BMP_HEADER_BYTES, true)
  view.setInt32(18, width, true)
  view.setInt32(22, height, true)
  view.setUint16(28, 8, true) // bits per pixel
  view.setUint32(30, BMP_RUN_LENGTH_8_BIT, true)
  return bytes
}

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
