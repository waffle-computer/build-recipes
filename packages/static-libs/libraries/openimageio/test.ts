import assert from "node:assert/strict"
import { CONSUMER_PROGRAM, type LibraryTest } from "../../scripts/recipe.ts"
import { OIIO_IMAGE_TESTS, OIIO_UTIL_TESTS } from "./recipe.ts"

const decoder = new TextDecoder()
const WIDTH = 67
const HEIGHT = 41
/** Formats Blender reads and writes through OpenImageIO; each must be embedded in the library. */
const REQUIRED_FORMATS = ["png", "tiff", "openexr", "jpeg"]

/**
 * Programs whose defaults only repeat a benchmark: thread_test starts 100,000 threads, and
 * imageinout_test times 4096x2048 tiled files five times over after its format checks.
 */
const PROGRAM_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  imageinout_test: ["--trials", "1"],
  thread_test: ["--iters", "400", "--threads", "4"],
}

interface RoundTrip {
  readonly stored: string
  readonly channels: number
  /** Largest per-channel difference allowed between the written and the read pixels. */
  readonly maxError: number
  readonly meanError: number
}

/**
 * The consumer writes k/255 values, which 8- and 16-bit files hold exactly. Half floats keep 11
 * significant bits. JPEG is lossy even at 4:4:4
 * and near-top quality, so its bounds are loose.
 */
const ROUND_TRIPS: Readonly<Record<string, RoundTrip>> = {
  "image.png": { stored: "uint8", channels: 4, maxError: 1e-6, meanError: 1e-6 },
  "image.tif": { stored: "uint16", channels: 4, maxError: 1e-6, meanError: 1e-6 },
  "image.exr": { stored: "half", channels: 4, maxError: 2 ** -11, meanError: 2 ** -12 },
  "image.jpg": { stored: "uint8", channels: 3, maxError: 0.05, meanError: 0.01 },
}

async function checkRoundTrips(run: Parameters<LibraryTest>[0]["run"]): Promise<void> {
  const result = await run(CONSUMER_PROGRAM, [])
  const stdout = decoder.decode(result.stdout)
  assert.equal(result.code, 0, `${CONSUMER_PROGRAM}: ${stdout}${result.stderr}`)
  const [formats, ...lines] = stdout.trim().split("\n")
  const embedded = new Set(formats.replace(/^formats /, "").split(","))
  for (const format of REQUIRED_FORMATS) assert.ok(embedded.has(format), `${format} plugin missing`)
  const seen = lines.map((line) => {
    const [file, stored, channels, width, height, maxError, meanError] = line.split(" ")
    const expected = ROUND_TRIPS[file]
    assert.ok(expected, `unexpected consumer output: ${line}`)
    assert.equal(stored, expected.stored, `${file} stored type`)
    assert.deepEqual([channels, width, height].map(Number), [expected.channels, WIDTH, HEIGHT])
    assert.ok(Number(maxError) <= expected.maxError, `${file} max error ${maxError}`)
    assert.ok(Number(meanError) <= expected.meanError, `${file} mean error ${meanError}`)
    return file
  })
  assert.deepEqual(seen, Object.keys(ROUND_TRIPS))
}

export default (async ({ run }) => {
  for (const program of OIIO_UTIL_TESTS.concat(OIIO_IMAGE_TESTS)) {
    const result = await run(program, PROGRAM_ARGUMENTS[program] ?? [])
    assert.equal(result.code, 0, `${program}: ${decoder.decode(result.stdout)}${result.stderr}`)
  }
  await checkRoundTrips(run)
}) satisfies LibraryTest
