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

const TIFF_VERSION = 42
const TIFF_LONG = 4
/** The directory starts after the byte order, the version and the directory's own offset. */
const TIFF_DIRECTORY_OFFSET = 8
const TIFF_TAG = {
  WIDTH: 256,
  HEIGHT: 257,
  BITS_PER_SAMPLE: 258,
  COMPRESSION: 259,
  PHOTOMETRIC: 262,
  STRIP_OFFSETS: 273,
  SAMPLES_PER_PIXEL: 277,
  ROWS_PER_STRIP: 278,
  STRIP_BYTE_COUNTS: 279,
  TILE_WIDTH: 322,
  TILE_HEIGHT: 323,
  TILE_OFFSETS: 324,
  TILE_BYTE_COUNTS: 325,
} as const
const TIFF_UNCOMPRESSED = 1
const TIFF_BLACK_IS_ZERO = 1

type TiffEntry = readonly [tag: number, value: number]

/** An uncompressed little-endian file with 8 bits per sample. Entries must be in order of tag. */
function tiffFile(entries: readonly TiffEntry[], channels: number): Uint8Array {
  const directoryBytes = 2 + entries.length * 12 + 4
  const bitsOffset = TIFF_DIRECTORY_OFFSET + directoryBytes
  const bytes = new Uint8Array(PADDED_BYTES)
  bytes.set(Buffer.from("II", "latin1"))
  const view = new DataView(bytes.buffer)
  view.setUint16(2, TIFF_VERSION, true)
  view.setUint32(4, TIFF_DIRECTORY_OFFSET, true)
  view.setUint16(TIFF_DIRECTORY_OFFSET, entries.length, true)
  for (const [index, [tag, value]] of entries.entries()) {
    const start = TIFF_DIRECTORY_OFFSET + 2 + index * 12
    const perChannel = tag === TIFF_TAG.BITS_PER_SAMPLE
    view.setUint16(start, tag, true)
    view.setUint16(start + 2, TIFF_LONG, true)
    view.setUint32(start + 4, perChannel ? channels : 1, true)
    view.setUint32(start + 8, perChannel ? bitsOffset : value, true)
  }
  for (let channel = 0; channel < channels; channel++) {
    view.setUint32(bitsOffset + channel * 4, 8, true)
  }
  return bytes
}

/** A TIFF file whose rows are all in one strip. */
export const oneStripTiff = (width: number, height: number, channels: number): Uint8Array =>
  tiffFile(
    [
      [TIFF_TAG.WIDTH, width],
      [TIFF_TAG.HEIGHT, height],
      [TIFF_TAG.BITS_PER_SAMPLE, 0],
      [TIFF_TAG.COMPRESSION, TIFF_UNCOMPRESSED],
      [TIFF_TAG.PHOTOMETRIC, TIFF_BLACK_IS_ZERO],
      [TIFF_TAG.STRIP_OFFSETS, TIFF_DIRECTORY_OFFSET],
      [TIFF_TAG.SAMPLES_PER_PIXEL, channels],
      [TIFF_TAG.ROWS_PER_STRIP, height],
      [TIFF_TAG.STRIP_BYTE_COUNTS, 1],
    ],
    channels,
  )

/** A TIFF file with a small square image in the corner of one large square tile. */
export const oneTileTiff = (size: number, tileSize: number, channels: number): Uint8Array =>
  tiffFile(
    [
      [TIFF_TAG.WIDTH, size],
      [TIFF_TAG.HEIGHT, size],
      [TIFF_TAG.BITS_PER_SAMPLE, 0],
      [TIFF_TAG.COMPRESSION, TIFF_UNCOMPRESSED],
      [TIFF_TAG.PHOTOMETRIC, TIFF_BLACK_IS_ZERO],
      [TIFF_TAG.SAMPLES_PER_PIXEL, channels],
      [TIFF_TAG.TILE_WIDTH, tileSize],
      [TIFF_TAG.TILE_HEIGHT, tileSize],
      [TIFF_TAG.TILE_OFFSETS, TIFF_DIRECTORY_OFFSET],
      [TIFF_TAG.TILE_BYTE_COUNTS, 1],
    ],
    channels,
  )
