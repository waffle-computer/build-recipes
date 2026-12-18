/** Images in the two formats OpenImageIO reads but cannot write. */

/** A color sample from 0 to 255. */
export type Sample = (x: number, y: number, channel: number) => number

interface TestImage {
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

/** An uncompressed 32-bit DDS texture. */
export function ddsImage({ width, height, sample }: TestImage): Uint8Array {
  const bytes = new Uint8Array(DDS_HEADER_BYTES + width * height * DDS_CHANNELS)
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

const PSD_CHANNELS = 3
const PSD_COLOR_MODE_RGB = 3
const PSD_BITS_PER_CHANNEL = 8
const PSD_COMPRESSION = { RAW: 0, RUN_LENGTH: 1 } as const
const PSD_ICC_PROFILE_RESOURCE = 1039
/** Every row of the layer is one run of this many unequal bytes, with a byte for its length. */
const PSD_LAYER_SIZE = 8
const PSD_LAYER_ROW_BYTES = 1 + PSD_LAYER_SIZE

/** Photoshop's format for large images keeps 64-bit layer lengths and 32-bit row lengths. */
const PHOTOSHOP_VERSION = { PSD: 1, PSB: 2 } as const
type PhotoshopVersion = (typeof PHOTOSHOP_VERSION)[keyof typeof PHOTOSHOP_VERSION]

const ascii = (text: string) => Buffer.from(text, "latin1")

function bigEndian16(...values: readonly number[]): Buffer {
  return Buffer.from(values.flatMap((value) => [(value >> 8) & 0xff, value & 0xff]))
}

function bigEndian32(...values: readonly number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 4)
  for (const [index, value] of values.entries()) bytes.writeUInt32BE(value, index * 4)
  return bytes
}

function psdLength(value: number, version: PhotoshopVersion = PHOTOSHOP_VERSION.PSD): Buffer {
  return version === PHOTOSHOP_VERSION.PSB ? bigEndian32(0, value) : bigEndian32(value)
}

/** A part of a Photoshop file that starts with its own length. */
function psdSection(...parts: readonly Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  return Buffer.concat([psdLength(body.length), body])
}

/** An image resource, as every file Photoshop saves has. The profile itself is not a valid one. */
function psdResources(): Buffer {
  const profile = psdSection(Buffer.alloc(16))
  return psdSection(ascii("8BIM"), bigEndian16(PSD_ICC_PROFILE_RESOURCE, 0), profile)
}

/** One channel of a square layer. An empty layer still has the compression of its channels. */
function psdLayerChannel(size: number, channel: number, version: PhotoshopVersion): Buffer {
  const rows = Array.from({ length: size }, (_, y) =>
    Buffer.from([size - 1].concat(Array.from({ length: size }, (_, x) => x + y + channel))),
  )
  const rowLengths = rows.map(() => PSD_LAYER_ROW_BYTES)
  const lengths =
    version === PHOTOSHOP_VERSION.PSB ? bigEndian32(...rowLengths) : bigEndian16(...rowLengths)
  return Buffer.concat([bigEndian16(PSD_COMPRESSION.RUN_LENGTH), lengths].concat(rows))
}

interface PsdLayer {
  readonly record: Buffer
  readonly channels: Buffer
}

/** A run-length encoded square layer in the top left corner. */
function psdLayer(size: number, version: PhotoshopVersion): PsdLayer {
  const channels = Array.from({ length: PSD_CHANNELS }, (_, channel) =>
    psdLayerChannel(size, channel, version),
  )
  const record = [bigEndian32(0, 0, size, size), bigEndian16(PSD_CHANNELS)].concat(
    channels.flatMap((data, channel) => [bigEndian16(channel), psdLength(data.length, version)]),
    ascii("8BIMnorm"),
    Buffer.from([255, 0, 0, 0]), // opacity, clipping, flags, filler
    psdSection(bigEndian32(0, 0), Buffer.alloc(4)), // no mask, no blending ranges, no name
  )
  return { record: Buffer.concat(record), channels: Buffer.concat(channels) }
}

/** A small layer and an empty one. */
function psdLayers(version: PhotoshopVersion): Buffer {
  const layers = [psdLayer(PSD_LAYER_SIZE, version), psdLayer(0, version)]
  const info = Buffer.concat(
    [bigEndian16(layers.length)].concat(
      layers.map(({ record }) => record),
      layers.map(({ channels }) => channels),
    ),
  )
  const length = psdLength(info.length, version)
  return Buffer.concat([psdLength(length.length + info.length, version), length, info])
}

function photoshopImage(
  { width, height, sample }: TestImage,
  version: PhotoshopVersion,
): Uint8Array {
  const header = Buffer.concat([
    ascii("8BPS"),
    bigEndian16(version, 0, 0, 0, PSD_CHANNELS), // six reserved bytes after the version
    bigEndian32(height, width),
    bigEndian16(PSD_BITS_PER_CHANNEL, PSD_COLOR_MODE_RGB),
    psdSection(), // color mode data
    psdResources(),
    psdLayers(version),
    bigEndian16(PSD_COMPRESSION.RAW),
  ])
  const bytes = new Uint8Array(header.length + width * height * PSD_CHANNELS)
  bytes.set(header)
  for (let channel = 0; channel < PSD_CHANNELS; channel++) {
    const plane = header.length + channel * width * height
    for (let pixel = 0; pixel < width * height; pixel++) {
      bytes[plane + pixel] = sample(pixel % width, Math.floor(pixel / width), channel)
    }
  }
  return bytes
}

/** An uncompressed 8-bit RGB Photoshop file with a small layer and an empty one. */
export const psdImage = (image: TestImage): Uint8Array =>
  photoshopImage(image, PHOTOSHOP_VERSION.PSD)

/** The same in Photoshop's format for large images. */
export const psbImage = (image: TestImage): Uint8Array =>
  photoshopImage(image, PHOTOSHOP_VERSION.PSB)
