import assert from "node:assert/strict"
import { dirname } from "node:path/posix"
import type { LibraryTest, LibraryTestContext } from "../../scripts/recipe.ts"
import { checkImpossibleSizes, checkLargeImages, checkLargeLayers } from "./memory-checks.ts"
import { OIIO_FORMATS, OIIO_IMAGE_TESTS, OIIO_UTIL_TESTS } from "./recipe.ts"
import { type Consumer, consumer } from "./run-consumer.ts"
import { GENERATED, HEIGHT, IMAGES, readerArguments, testPattern, WIDTH } from "./stored-images.ts"

const decoder = new TextDecoder()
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
    const image = GENERATED[file]
    if (!image) continue
    const bytes = image({ width: WIDTH, height: HEIGHT, sample: testPattern })
    await context.runtime.filesystem.writeFile(`${context.directory}/${file}`, bytes)
    lines.push(...(await consume("compare", format, file)))
  }
  assert.deepEqual(lines.map(checkImage).toSorted(), IMAGES.map(({ file }) => file).toSorted())
  for (const { format, file } of IMAGES) {
    for (const options of readerArguments(format)) {
      const [line = ""] = await consume(...options, "compare", format, file)
      checkImage(line)
    }
  }
  const tested = new Set(IMAGES.map(({ format }) => format))
  const testedFormats = Array.from(tested)
  testedFormats.sort()
  assert.deepEqual(testedFormats, OIIO_FORMATS.toSorted())
}

/** The program fails when a damaged copy throws, or lacks pixels and reads without an error. */
async function checkDamagedFiles(consume: Consumer): Promise<void> {
  for (const { format, file } of IMAGES) {
    for (const options of readerArguments(format)) {
      await consume(...options, "cut", format, file)
      const [line = ""] = await consume(...options, "corrupt", format, file)
      const [copies = 0, errors = 0] = line.split(" ").slice(2).map(Number)
      assert.ok(errors > 0 && errors < copies, line)
    }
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
}

async function memoryPart(context: LibraryTestContext): Promise<void> {
  const consume = consumer(context)
  await checkLargeImages(context, consume)
  await checkLargeLayers(context, consume)
  await checkImpossibleSizes(context, consume)
}

export default [upstreamPart, imagesPart, memoryPart] satisfies readonly LibraryTest[]
