/** DDS textures, which OpenImageIO reads but cannot write, and what all the test's files show. */

/** A color sample from 0 to 255. */
export type Sample = (x: number, y: number, channel: number) => number

export interface TestImage {
  readonly width: number
  readonly height: number
  readonly sample: Sample
}

const DDS_HEADER_BYTES = 128
const DDS_CHANNELS = 4
/** Where each channel's byte is in a BGRA pixel. */
const BGRA_OFFSETS = [2, 1, 0, 3] as const

/** Header words after the magic number, by index. The ones left out are zero. */
const DDS_HEADER_WORDS = {
  SIZE: 1,
  FLAGS: 2,
  HEIGHT: 3,
  WIDTH: 4,
  PITCH: 5,
  PIXEL_FORMAT_SIZE: 19,
  PIXEL_FORMAT_FLAGS: 20,
  BITS_PER_PIXEL: 22,
  MASKS: 23,
  CAPABILITIES: 27,
} as const
/** The size, pitch and pixel format fields are set. */
const DDS_FLAGS = 0x100f
const DDS_PIXEL_FORMAT_RGBA = 0x41
const DDS_CAPABILITY_TEXTURE = 0x1000
const DDS_BGRA_MASKS = [0x00ff_0000, 0x0000_ff00, 0x0000_00ff, 0xff00_0000] as const

/** The header of an uncompressed 32-bit DDS texture. */
export function ddsHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(DDS_HEADER_BYTES)
  bytes.set(Buffer.from("DDS ", "latin1"))
  const view = new DataView(bytes.buffer)
  const word = (index: number, value: number) => view.setUint32(index * 4, value, true)
  word(DDS_HEADER_WORDS.SIZE, 124)
  word(DDS_HEADER_WORDS.FLAGS, DDS_FLAGS)
  word(DDS_HEADER_WORDS.HEIGHT, height)
  word(DDS_HEADER_WORDS.WIDTH, width)
  word(DDS_HEADER_WORDS.PITCH, width * DDS_CHANNELS)
  word(DDS_HEADER_WORDS.PIXEL_FORMAT_SIZE, 32)
  word(DDS_HEADER_WORDS.PIXEL_FORMAT_FLAGS, DDS_PIXEL_FORMAT_RGBA)
  word(DDS_HEADER_WORDS.BITS_PER_PIXEL, 8 * DDS_CHANNELS)
  for (const [channel, mask] of DDS_BGRA_MASKS.entries()) {
    word(DDS_HEADER_WORDS.MASKS + channel, mask)
  }
  word(DDS_HEADER_WORDS.CAPABILITIES, DDS_CAPABILITY_TEXTURE)
  return bytes
}

/** An uncompressed 32-bit DDS texture. */
export function ddsImage({ width, height, sample }: TestImage): Uint8Array {
  const bytes = new Uint8Array(DDS_HEADER_BYTES + width * height * DDS_CHANNELS)
  bytes.set(ddsHeader(width, height))
  for (let pixel = 0; pixel < width * height; pixel++) {
    const start = DDS_HEADER_BYTES + pixel * DDS_CHANNELS
    const x = pixel % width
    const y = Math.floor(pixel / width)
    for (const [channel, offset] of BGRA_OFFSETS.entries()) {
      bytes[start + offset] = sample(x, y, channel)
    }
  }
  return bytes
}
