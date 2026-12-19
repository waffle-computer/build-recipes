/** Photoshop files, which OpenImageIO reads but cannot write. */
import { deflateSync } from "node:zlib"
import type { Sample, TestImage } from "./test-images.ts"

const PSD_CHANNELS = 3
const PSD_COLOR_MODE_RGB = 3
const PSD_COMPRESSION = { RAW: 0, RUN_LENGTH: 1, ZIP: 2, ZIP_PREDICTION: 3 } as const
const PSD_ICC_PROFILE_RESOURCE = 1039
const PSD_LAYER_SIZE = 8
/** A user mask has a size of its own. */
const PSD_MASK_SIZE = 12
const PSD_MASK_VALUE = 0xff
/** Channels of a layer that are not colors have these numbers. */
const PSD_CHANNEL = { LAYER_MASK: -2, USER_MASK: -3 } as const
/** The block that holds the layers of a 16-bit file. Others have them in a section of their own. */
const PSD_LAYERS_16_BIT_BLOCK = "8BIMLr16"
type PsdCompression = (typeof PSD_COMPRESSION)[keyof typeof PSD_COMPRESSION]
type PsdDepth = 8 | 16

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
  readonly depth: PsdDepth
  readonly compression: PsdCompression
  readonly masked: boolean
}

interface PsdChannel {
  readonly id: number
  readonly data: Buffer
}

/** The samples of one row, as they are or each as its difference from the one before. */
function psdRow(samples: readonly number[], { depth, compression }: PsdLayerOptions): Buffer {
  // 257 makes 0 to 255 the same shades in 16 bits.
  const values = depth === 16 ? samples.map((value) => value * 257) : samples
  const stored =
    compression === PSD_COMPRESSION.ZIP_PREDICTION
      ? values.map((value, x) => value - (values[x - 1] ?? 0))
      : values
  return depth === 16 ? bigEndian16(...stored) : Buffer.from(stored.map((value) => value & 0xff))
}

/** Every row is a single run of unequal bytes after a byte for its length. */
function psdRunLengthRows(rows: readonly Buffer[], version: PhotoshopVersion): Buffer {
  const rowLengths = rows.map((row) => 1 + row.length)
  const lengths =
    version === PHOTOSHOP_VERSION.PSB ? bigEndian32(...rowLengths) : bigEndian16(...rowLengths)
  return Buffer.concat(
    [lengths].concat(rows.flatMap((row) => [Buffer.from([row.length - 1]), row])),
  )
}

function psdRows(rows: readonly Buffer[], { version, compression }: PsdLayerOptions): Buffer {
  switch (compression) {
    case PSD_COMPRESSION.RAW:
      return Buffer.concat(rows)
    case PSD_COMPRESSION.RUN_LENGTH:
      return psdRunLengthRows(rows, version)
    case PSD_COMPRESSION.ZIP:
    case PSD_COMPRESSION.ZIP_PREDICTION:
      return deflateSync(Buffer.concat(rows))
  }
}

/** One square channel of a layer. An empty one still has its compression. */
function psdChannel(
  id: number,
  size: number,
  value: (x: number, y: number) => number,
  options: PsdLayerOptions,
): PsdChannel {
  const rows = Array.from({ length: size }, (_, y) =>
    psdRow(
      Array.from({ length: size }, (_, x) => value(x, y)),
      options,
    ),
  )
  return { id, data: Buffer.concat([bigEndian16(options.compression), psdRows(rows, options)]) }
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
  readonly channels: readonly Buffer[]
}

interface PsdLayerPlace {
  readonly width: number
  readonly height: number
  readonly version: PhotoshopVersion
  readonly maskData: Buffer
}

/** A layer in the top left corner. */
function psdLayer(
  channels: readonly PsdChannel[],
  { width, height, version, maskData }: PsdLayerPlace,
): PsdLayer {
  const record = [bigEndian32(0, 0, height, width), bigEndian16(channels.length)].concat(
    channels.flatMap(({ id, data }) => [bigEndian16(id), psdLength(data.length, version)]),
    ascii("8BIMnorm"),
    Buffer.from([255, 0, 0, 0]), // opacity, clipping, flags, filler
    // The two zeros are for no blending ranges and no name.
    psdSection(maskData, bigEndian32(0), Buffer.alloc(4)),
  )
  return { record: Buffer.concat(record), channels: channels.map(({ data }) => data) }
}

/** A square layer with the same pixels as that part of the composite. */
function sampledLayer(options: PsdLayerOptions): PsdLayer {
  const { size, sample, version, masked } = options
  const colors = Array.from({ length: PSD_CHANNELS }, (_, channel) =>
    psdChannel(channel, size, (x, y) => sample(x, y, channel), options),
  )
  return psdLayer(masked ? colors.concat(psdMasks(options)) : colors, {
    width: size,
    height: size,
    version,
    maskData: masked ? psdMaskData(size) : psdSection(),
  })
}

/** The layers' section: their number, what they are, then their pixels. */
function psdLayersInfo(layers: readonly PsdLayer[]): Buffer {
  return Buffer.concat(
    [bigEndian16(layers.length)].concat(
      layers.map(({ record }) => record),
      layers.flatMap(({ channels }) => channels),
    ),
  )
}

function psdLayers(layers: readonly PsdLayer[], version: PhotoshopVersion): Buffer {
  const info = psdLayersInfo(layers)
  const length = psdLength(info.length, version)
  return Buffer.concat([psdLength(length.length + info.length, version), length, info])
}

/** In a 16-bit file the layers' own section, and the one for a global mask, are empty. */
function psdLayers16(layers: readonly PsdLayer[]): Buffer {
  const block = psdSection(psdLayersInfo(layers))
  const padding = Buffer.alloc(-block.length & 3) // to a multiple of 4, which the length leaves out
  return psdSection(psdSection(), psdSection(), ascii(PSD_LAYERS_16_BIT_BLOCK), block, padding)
}

/** Everything before the pixels of the composite, which follow uncompressed, color by color. */
function photoshopHeader(
  { width, height }: Pick<TestImage, "width" | "height">,
  version: PhotoshopVersion,
  depth: PsdDepth,
  layers: Buffer,
): Buffer {
  return Buffer.concat([
    ascii("8BPS"),
    bigEndian16(version, 0, 0, 0, PSD_CHANNELS), // six reserved bytes after the version
    bigEndian32(height, width),
    bigEndian16(depth, PSD_COLOR_MODE_RGB),
    psdSection(), // color mode data
    psdResources(),
    layers,
    bigEndian16(PSD_COMPRESSION.RAW),
  ])
}

/** Images in the 8-bit files: the composite and the layers that are not empty. */
export const PHOTOSHOP_IMAGES = 6

/** Two layers with masks, one for each other compression, whose place depends on their length. */
function photoshopImage(
  { width, height, sample }: TestImage,
  version: PhotoshopVersion,
): Uint8Array {
  const small = { size: PSD_LAYER_SIZE, sample, version, depth: 8, masked: false } as const
  const layers = [
    sampledLayer({ ...small, compression: PSD_COMPRESSION.RAW, masked: true }),
    sampledLayer({ ...small, compression: PSD_COMPRESSION.RUN_LENGTH, masked: true }),
    sampledLayer({ ...small, compression: PSD_COMPRESSION.RUN_LENGTH }),
    sampledLayer({ ...small, compression: PSD_COMPRESSION.ZIP }),
    sampledLayer({ ...small, compression: PSD_COMPRESSION.ZIP_PREDICTION }),
    sampledLayer({ ...small, compression: PSD_COMPRESSION.RUN_LENGTH, size: 0 }),
  ]
  const header = photoshopHeader({ width, height }, version, 8, psdLayers(layers, version))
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

/** An uncompressed 8-bit RGB Photoshop file with five small layers and an empty one. */
export const psdImage = (image: TestImage): Uint8Array =>
  photoshopImage(image, PHOTOSHOP_VERSION.PSD)

/** The same in Photoshop's format for large images. */
export const psbImage = (image: TestImage): Uint8Array =>
  photoshopImage(image, PHOTOSHOP_VERSION.PSB)

/** Images in the 16-bit file. */
export const PHOTOSHOP_16_BIT_IMAGES = 3

/** A 16-bit file with one uncompressed layer and one compressed the way Photoshop does it. */
export function psd16Image({ width, height, sample }: TestImage): Uint8Array {
  const version = PHOTOSHOP_VERSION.PSD
  const depth = 16
  const small = { size: PSD_LAYER_SIZE, sample, version, depth, masked: false } as const
  const layers = psdLayers16([
    sampledLayer({ ...small, compression: PSD_COMPRESSION.RAW }),
    sampledLayer({ ...small, compression: PSD_COMPRESSION.ZIP_PREDICTION }),
  ])
  const options = { ...small, compression: PSD_COMPRESSION.RAW }
  const rows = Array.from({ length: PSD_CHANNELS * height }, (_, row) =>
    psdRow(
      Array.from({ length: width }, (_, x) => sample(x, row % height, Math.floor(row / height))),
      options,
    ),
  )
  return Buffer.concat([photoshopHeader({ width, height }, version, depth, layers)].concat(rows))
}

/** A layer of one value, stored in a few bytes however large it is. */
function zipLayer(width: number, height: number, value: number, storedBytes: number): PsdLayer {
  const pixels = deflateSync(Buffer.alloc(storedBytes, value))
  const data = Buffer.concat([bigEndian16(PSD_COMPRESSION.ZIP), pixels])
  const channels = Array.from({ length: PSD_CHANNELS }, (_, id) => ({ id, data }))
  return psdLayer(channels, {
    width,
    height,
    version: PHOTOSHOP_VERSION.PSB,
    maskData: psdSection(),
  })
}

function psbWithLayers(layers: readonly PsdLayer[]): Uint8Array {
  const version = PHOTOSHOP_VERSION.PSB
  const composite = { width: PSD_LAYER_SIZE, height: PSD_LAYER_SIZE }
  const header = photoshopHeader(composite, version, 8, psdLayers(layers, version))
  return Buffer.concat([header, Buffer.alloc(PSD_LAYER_SIZE ** 2 * PSD_CHANNELS)])
}

/** A file with large square layers. Every sample of one is its number in the file. */
export const psbWithLargeLayers = (count: number, size: number): Uint8Array =>
  psbWithLayers(
    Array.from({ length: count }, (_, layer) => zipLayer(size, size, layer + 1, size * size)),
  )

/**
 * A file with a layer whose channels need 4 GiB and 1 MiB each. They have only the 1 MiB, which is
 * what 32 bits keep of the size.
 */
export const psbWithTooLargeLayer = (): Uint8Array =>
  psbWithLayers([zipLayer(65_536, 65_552, 1, 2 ** 20)])
