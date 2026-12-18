import assert from "node:assert/strict"
import { dirname } from "node:path/posix"
import {
  CONSUMER_PROGRAM,
  type LibraryTest,
  type LibraryTestContext,
} from "../../scripts/recipe.ts"
import { OIIO_FORMATS, OIIO_IMAGE_TESTS, OIIO_UTIL_TESTS } from "./recipe.ts"
import { ddsImage, PHOTOSHOP_IMAGES, psbImage, psdImage, type Sample } from "./test-images.ts"

const decoder = new TextDecoder()
const WIDTH = 67
const HEIGHT = 41
const LARGE_SIZE = 8192
const MEBIBYTE = 2 ** 20
/** These readers decode the whole image into memory of their own before they copy it. */
const WHOLE_IMAGE_READERS: ReadonlySet<string> = new Set(["openexr", "targa", "dds"])
/** These read a part of at most 64 MiB at a time: TIFF its compressed strips, HDR its floats. */
const PARTIAL_READERS: ReadonlySet<string> = new Set(["tiff", "hdr"])
const READ_PART_BYTES = 64 * MEBIBYTE
/**
 * What else reading a large image may take. A native build of this version, reading the same files
 * on 1 to 16 threads, needs at most 10 MB more than the pixels and the buffers above (OpenEXR needs
 * the most). The rest is for a heap that never shrinks, whose size varies with how the threads run.
 */
const READ_OVERHEAD_BYTES = (10 + 32) * MEBIBYTE
const EXECUTABLE_MODE = 0o755
const encoder = new TextEncoder()

/**
 * thread_test starts 100,000 threads by default. imageinout_test goes on to time 4096x2048 tiled
 * files after its format checks.
 */
const PROGRAM_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  imageinout_test: ["--trials", "0"],
  thread_test: ["--iters", "400", "--threads", "4"],
}

interface StoredImage {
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

const testPattern: Sample = (x, y, channel) => (x * 3 + y * 5 + channel * 61) % 256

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
const IMAGES: readonly StoredImage[] = [
  { format: "png", file: "image.png", stored: "uint8", channels: 4, ...EXACT },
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
  { format: "dpx", file: "image.dpx", stored: "uint16", channels: 4, ...EXACT },
  { format: "hdr", file: "image.hdr", stored: "float", channels: 3, ...radianceErrors(3) },
  { format: "targa", file: "image.tga", stored: "uint8", channels: 4, ...EXACT },
  { format: "dds", file: "image.dds", stored: "uint8", channels: 4, ...EXACT },
  { ...PHOTOSHOP, file: "image.psd" },
  { ...PHOTOSHOP, file: "image.psb" },
]

/** OpenImageIO has no writer for these, so the test makes the files. */
const READ_ONLY: Readonly<Record<string, typeof ddsImage>> = {
  "image.dds": ddsImage,
  "image.psd": psdImage,
  "image.psb": psbImage,
}

type Consumer = (...args: readonly string[]) => Promise<string[]>

function consumer({ run }: LibraryTestContext): Consumer {
  return async (...args) => {
    const result = await run(CONSUMER_PROGRAM, args)
    const stdout = decoder.decode(result.stdout)
    assert.equal(result.code, 0, `${CONSUMER_PROGRAM} ${args.join(" ")}: ${stdout}${result.stderr}`)
    return stdout.trim().split("\n")
  }
}

function checkImage(line: string): string {
  const [file, stored, channels, width, height, images, maxError, meanError] = line.split(" ")
  const expected = IMAGES.find((image) => image.file === file)
  assert.ok(expected, `unexpected consumer output: ${line}`)
  assert.equal(stored, expected.stored, `${file} stored type`)
  assert.deepEqual([channels, width, height].map(Number), [expected.channels, WIDTH, HEIGHT])
  assert.equal(Number(images), expected.images ?? 1, `${file} images`)
  assert.ok(Number(maxError) <= expected.maxError, `${file} max error ${maxError}`)
  assert.ok(Number(meanError) <= expected.meanError, `${file} mean error ${meanError}`)
  return file!
}

/** Every enabled format reads the test image, and every one with a writer writes it first. */
async function checkImages(context: LibraryTestContext, consume: Consumer): Promise<void> {
  const [formats = "", ...lines] = await consume("round-trips")
  const embedded = formats.replace(/^formats /, "").split(",")
  assert.deepEqual(embedded.toSorted(), OIIO_FORMATS.concat("null").toSorted())
  for (const { format, file } of IMAGES) {
    const image = READ_ONLY[file]
    if (!image) continue
    const bytes = image({ width: WIDTH, height: HEIGHT, sample: testPattern })
    await context.runtime.filesystem.writeFile(`${context.directory}/${file}`, bytes)
    lines.push(...(await consume("compare", format, file)))
  }
  assert.deepEqual(lines.map(checkImage).toSorted(), IMAGES.map(({ file }) => file).toSorted())
  const tested = new Set(IMAGES.map(({ format }) => format))
  assert.deepEqual(Array.from(tested).toSorted(), OIIO_FORMATS.toSorted())
}

/** The program fails when a damaged copy throws, or lacks pixels and reads without an error. */
async function checkDamagedFiles(consume: Consumer): Promise<void> {
  for (const { format, file } of IMAGES) {
    await consume("cut", format, file)
    const [line = ""] = await consume("corrupt", format, file)
    const [copies = 0, errors = 0] = line.split(" ").slice(2).map(Number)
    assert.ok(errors > 0 && errors < copies, line)
  }
}

function readBufferBytes(format: string, pixelBytes: number): number {
  if (WHOLE_IMAGE_READERS.has(format)) return pixelBytes
  return PARTIAL_READERS.has(format) ? READ_PART_BYTES : 0
}

/** Reading a large image takes the memory of its pixels, its reader's buffers and a fixed amount. */
async function checkLargeImages(context: LibraryTestContext, consume: Consumer): Promise<void> {
  const { filesystem } = context.runtime
  for (const { format, file: small } of IMAGES) {
    const file = `large-${small}`
    const path = `${context.directory}/${file}`
    const image = READ_ONLY[small]
    if (image) {
      const sample: Sample = (x, y, channel) => (x + y + channel) % 256
      await filesystem.writeFile(path, image({ width: LARGE_SIZE, height: LARGE_SIZE, sample }))
    } else {
      await consume("write-large", format, file, String(LARGE_SIZE))
    }
    const [line = ""] = await consume("read-large", format, file)
    await filesystem.remove(path)
    const [pixels = 0, before = 0, peak = 0] = line.split(" ").slice(2).map(Number)
    assert.ok(pixels >= LARGE_SIZE * LARGE_SIZE * 3, line)
    const expected = pixels + readBufferBytes(format, pixels)
    assert.ok(peak - before - expected <= READ_OVERHEAD_BYTES, line)
  }
}

/**
 * filesystem_test runs where CTest starts it, two directories below the build directory: it looks
 * for a file or two there, and searching from any other place could walk the whole file system. It
 * also wants a program named bash on the PATH, which it does not run.
 */
const FILESYSTEM_TEST = "filesystem_test"
const FILESYSTEM_TEST_DIRECTORY = "build/src/libutil"
const FILESYSTEM_TEST_FILES = ["build/cpack/License.txt", "build/include/OpenImageIO/oiioversion.h"]

async function runUpstreamTests({ run, directory }: LibraryTestContext): Promise<void> {
  for (const program of OIIO_UTIL_TESTS.concat(OIIO_IMAGE_TESTS)) {
    const options =
      program === FILESYSTEM_TEST ? { cwd: `${directory}/${FILESYSTEM_TEST_DIRECTORY}` } : {}
    const result = await run(program, PROGRAM_ARGUMENTS[program] ?? [], options)
    assert.equal(result.code, 0, `${program}: ${decoder.decode(result.stdout)}${result.stderr}`)
  }
}

/** Sets up what filesystem_test expects, with the shell its popen starts. */
async function prepareFilesystemTest({ runtime, directory }: LibraryTestContext): Promise<void> {
  const { filesystem } = runtime
  const shell = await filesystem.readFile(`${directory}/sh`)
  assert.ok(shell, "the test shell was not built")
  for (const path of ["/bin/sh", "/bin/bash"]) {
    await filesystem.writeFile(path, shell, { mode: EXECUTABLE_MODE })
  }
  await filesystem.mkdirp(`${directory}/${FILESYSTEM_TEST_DIRECTORY}`)
  for (const file of FILESYSTEM_TEST_FILES) {
    await filesystem.mkdirp(`${directory}/${dirname(file)}`)
    await filesystem.writeFile(`${directory}/${file}`, encoder.encode(`${file}\n`))
  }
}

async function upstreamPart(context: LibraryTestContext): Promise<void> {
  await prepareFilesystemTest(context)
  await runUpstreamTests(context)
}

async function imagesPart(context: LibraryTestContext): Promise<void> {
  const consume = consumer(context)
  await checkImages(context, consume)
  await checkDamagedFiles(consume)
  await checkLargeImages(context, consume)
}

export default [upstreamPart, imagesPart] satisfies readonly LibraryTest[]
