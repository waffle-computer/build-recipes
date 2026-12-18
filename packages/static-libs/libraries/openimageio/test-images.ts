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
const PSD_LAYER_SIZE = 8
/** A user mask has a size of its own. */
const PSD_MASK_SIZE = 12
const PSD_MASK_VALUE = 0xff
/** Channels of a layer that are not colors have these numbers. */
const PSD_CHANNEL = { LAYER_MASK: -2, USER_MASK: -3 } as const
type PsdCompression = (typeof PSD_COMPRESSION)[keyof typeof PSD_COMPRESSION]
/** The composite, the two layers with masks and the one without. Empty layers are not images. */
export const PHOTOSHOP_IMAGES = 4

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

interface PsdLayerOptions {
  readonly size: number
  readonly sample: Sample
  readonly version: PhotoshopVersion
  readonly compression: PsdCompression
  readonly masked: boolean
}

interface PsdChannel {
  readonly id: number
  readonly data: Buffer
}

/**
 * One square channel of a layer. In a compressed one, every row is a single run of unequal bytes
 * after a byte for its length. An empty channel still has its compression.
 */
function psdChannel(
  id: number,
  size: number,
  value: (x: number, y: number) => number,
  { version, compression }: PsdLayerOptions,
): PsdChannel {
  const rows = Array.from({ length: size }, (_, y) =>
    Buffer.from(Array.from({ length: size }, (_, x) => value(x, y))),
  )
  if (compression === PSD_COMPRESSION.RAW) {
    return { id, data: Buffer.concat([bigEndian16(compression)].concat(rows)) }
  }
  const rowLengths = rows.map((row) => 1 + row.length)
  const lengths =
    version === PHOTOSHOP_VERSION.PSB ? bigEndian32(...rowLengths) : bigEndian16(...rowLengths)
  const runs = rows.flatMap((row) => [Buffer.from([size - 1]), row])
  return { id, data: Buffer.concat([bigEndian16(compression), lengths].concat(runs)) }
}

/** The layer's own mask, and the user's, which Photoshop keeps when a vector mask changes it. */
function psdMasks(options: PsdLayerOptions): readonly PsdChannel[] {
  const value = () => PSD_MASK_VALUE
  return [
    psdChannel(PSD_CHANNEL.LAYER_MASK, options.size, value, options),
    psdChannel(PSD_CHANNEL.USER_MASK, PSD_MASK_SIZE, value, options),
  ]
}

/** Where both masks are. Each has a rectangle and two bytes for its flags and default color. */
function psdMaskData(size: number): Buffer {
  const flags = bigEndian16(0)
  const userMask = bigEndian32(0, 0, PSD_MASK_SIZE, PSD_MASK_SIZE)
  return psdSection(bigEndian32(0, 0, size, size), flags, flags, userMask)
}

interface PsdLayer {
  readonly record: Buffer
  readonly channels: Buffer
}

/** A square layer in the top left corner, with the same pixels as that part of the composite. */
function psdLayer(options: PsdLayerOptions): PsdLayer {
  const { size, sample, version, masked } = options
  const colors = Array.from({ length: PSD_CHANNELS }, (_, channel) =>
    psdChannel(channel, size, (x, y) => sample(x, y, channel), options),
  )
  const channels = masked ? colors.concat(psdMasks(options)) : colors
  const record = [bigEndian32(0, 0, size, size), bigEndian16(channels.length)].concat(
    channels.flatMap(({ id, data }) => [bigEndian16(id), psdLength(data.length, version)]),
    ascii("8BIMnorm"),
    Buffer.from([255, 0, 0, 0]), // opacity, clipping, flags, filler
    // The two zeros are for no blending ranges and no name.
    psdSection(masked ? psdMaskData(size) : psdSection(), bigEndian32(0), Buffer.alloc(4)),
  )
  return {
    record: Buffer.concat(record),
    channels: Buffer.concat(channels.map(({ data }) => data)),
  }
}

/** Two layers with masks, then a small one, whose place depends on their length, and an empty one. */
function psdLayers(sample: Sample, version: PhotoshopVersion): Buffer {
  const compression = PSD_COMPRESSION.RUN_LENGTH
  const small = { size: PSD_LAYER_SIZE, sample, version, compression, masked: false }
  const layers = [
    psdLayer({ ...small, compression: PSD_COMPRESSION.RAW, masked: true }),
    psdLayer({ ...small, masked: true }),
    psdLayer(small),
    psdLayer({ ...small, size: 0 }),
  ]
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
    psdLayers(sample, version),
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

/** An uncompressed 8-bit RGB Photoshop file with three small layers and an empty one. */
export const psdImage = (image: TestImage): Uint8Array =>
  photoshopImage(image, PHOTOSHOP_VERSION.PSD)

/** The same in Photoshop's format for large images. */
export const psbImage = (image: TestImage): Uint8Array =>
  photoshopImage(image, PHOTOSHOP_VERSION.PSB)
