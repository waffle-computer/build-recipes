/** The test image in every format, and how exactly each one keeps it. */
import { runLengthBitmap } from "./bitmap.ts"
import {
  PHOTOSHOP_16_BIT_IMAGES,
  PHOTOSHOP_IMAGES,
  psbImage,
  psd16Image,
  psdImage,
} from "./photoshop.ts"
import { interlacedPng } from "./png.ts"
import { ddsImage, type Sample } from "./test-images.ts"

export const WIDTH = 67
export const HEIGHT = 41

export interface StoredImage {
  readonly format: string
  readonly file: string
  readonly stored: string
  readonly channels: number
  /** Images in the file, when there are more than one. */
  readonly images?: number
  /** Largest per-channel difference allowed between the written and the read pixels. */
  readonly maxError: number
  readonly meanError: number
}

const EXACT = { maxError: 1e-6, meanError: 1e-6 }

export const testPattern: Sample = (x, y, channel) => (x * 3 + y * 5 + channel * 61) % 256

/**
 * Radiance files store a pixel as three 8-bit mantissas with one exponent, the one that puts the
 * largest channel between 1/2 and 1. The writer rounds the mantissas down, so every channel may be
 * off by up to one 256th of that power of two.
 */
function radianceErrors(channels: number): Pick<StoredImage, "maxError" | "meanError"> {
  const steps = Array.from({ length: WIDTH * HEIGHT }, (_, pixel) => {
    const x = pixel % WIDTH
    const y = Math.floor(pixel / WIDTH)
    const values = Array.from({ length: channels }, (_, channel) => testPattern(x, y, channel))
    const largest = Math.max(...values) / 255
    return 2 ** (Math.floor(Math.log2(largest)) + 1) / 256
  })
  const total = steps.reduce((sum, step) => sum + step, 0)
  return { maxError: Math.max(...steps), meanError: total / steps.length }
}

const PHOTOSHOP = {
  format: "psd",
  stored: "uint8",
  channels: 3,
  images: PHOTOSHOP_IMAGES,
  ...EXACT,
} as const

/**
 * The test image has k/255 values, which 8- and 16-bit files hold exactly. Half floats keep 11
 * significant bits. JPEG is lossy even at 4:4:4 and near-top quality, so its bounds are loose.
 */
export const IMAGES: readonly StoredImage[] = [
  { format: "png", file: "image.png", stored: "uint8", channels: 4, ...EXACT },
  { format: "png", file: "image-interlaced.png", stored: "uint8", channels: 4, ...EXACT },
  { format: "tiff", file: "image.tif", stored: "uint16", channels: 4, ...EXACT },
  {
    format: "openexr",
    file: "image.exr",
    stored: "half",
    channels: 4,
    maxError: 2 ** -11,
    meanError: 2 ** -12,
  },
  {
    format: "jpeg",
    file: "image.jpg",
    stored: "uint8",
    channels: 3,
    maxError: 0.05,
    meanError: 0.01,
  },
  { format: "bmp", file: "image.bmp", stored: "uint8", channels: 3, ...EXACT },
  { format: "bmp", file: "image-rle.bmp", stored: "uint8", channels: 3, ...EXACT },
  { format: "dpx", file: "image.dpx", stored: "uint16", channels: 4, ...EXACT },
  { format: "hdr", file: "image.hdr", stored: "float", channels: 3, ...radianceErrors(3) },
  { format: "sgi", file: "image.sgi", stored: "uint8", channels: 4, ...EXACT },
  { format: "targa", file: "image.tga", stored: "uint8", channels: 4, ...EXACT },
  { format: "dds", file: "image.dds", stored: "uint8", channels: 4, ...EXACT },
  { ...PHOTOSHOP, file: "image.psd" },
  { ...PHOTOSHOP, file: "image.psb" },
  { ...PHOTOSHOP, file: "image-16.psd", stored: "uint16", images: PHOTOSHOP_16_BIT_IMAGES },
]

/** OpenImageIO does not write these, so the test makes the files. */
export const GENERATED: Readonly<Record<string, typeof ddsImage>> = {
  "image-interlaced.png": interlacedPng,
  "image-rle.bmp": runLengthBitmap,
  "image.dds": ddsImage,
  "image.psd": psdImage,
  "image.psb": psbImage,
  "image-16.psd": psd16Image,
}

/**
 * OpenEXR files are read through OpenEXR's C library or its C++ one. An application chooses, and
 * Blender takes the C++ one, so everything is read with both.
 */
const READER_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  openexr: ["--openexr:core=1", "--openexr:core=0"],
}

/** The consumer's arguments for each way of reading a format. */
export const readerArguments = (format: string): readonly (readonly string[])[] =>
  READER_OPTIONS[format]?.map((option) => [option]) ?? [[]]
