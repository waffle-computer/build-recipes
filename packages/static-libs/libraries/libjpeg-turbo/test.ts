import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import type { LibraryTest, LibraryTestContext } from "../../scripts/recipe.ts"

/** The tjunittest variants upstream registers with CTest. */
const TJUNITTEST_CASES = [
  [],
  ["-alloc"],
  ["-yuv"],
  ["-yuv", "-alloc"],
  ["-yuv", "-noyuvpad"],
  ["-bmp"],
]

interface BitTest {
  readonly program: "cjpeg" | "djpeg" | "jpegtran"
  readonly args: readonly string[]
  readonly output: string
  readonly input: string
  readonly md5: string
}

/**
 * Upstream 8-bit add_bittest cases (CMakeLists.txt), in dependency order, with their expected
 * MD5 digests. The floating-point DCT cases are left out because their digests depend on the
 * host FPU mode.
 */
const BIT_TESTS: readonly BitTest[] = [
  {
    program: "cjpeg",
    args: ["-rgb", "-dct", "int", "-icc", "testimages/test1.icc"],
    output: "testout_rgb_islow.jpg",
    input: "testimages/testorig.ppm",
    md5: "1d44a406f61da743b5fd31c0a9abdca3",
  },
  {
    program: "djpeg",
    args: ["-dct", "int", "-ppm", "-icc", "testout_rgb_islow.icc"],
    output: "testout_rgb_islow.ppm",
    input: "testout_rgb_islow.jpg",
    md5: "00a257f5393fef8821f2b88ac7421291",
  },
  {
    program: "jpegtran",
    args: ["-copy", "all", "-icc", "testimages/test2.icc"],
    output: "testout_rgb_islow2.jpg",
    input: "testout_rgb_islow.jpg",
    md5: "31d121e57b6c2934c890a7fc7763bcd4",
  },
  {
    program: "djpeg",
    args: ["-dct", "int", "-rgb565", "-dither", "none", "-bmp"],
    output: "testout_rgb_islow_565.bmp",
    input: "testout_rgb_islow.jpg",
    md5: "f07d2e75073e4bb10f6c6f4d36e2e3be",
  },
  {
    program: "djpeg",
    args: ["-dct", "int", "-rgb565", "-bmp"],
    output: "testout_rgb_islow_565D.bmp",
    input: "testout_rgb_islow.jpg",
    md5: "4cfa0928ef3e6bb626d7728c924cfda4",
  },
  {
    program: "cjpeg",
    args: ["-sample", "2x1", "-dct", "fast", "-opt"],
    output: "testout_422_ifast_opt.jpg",
    input: "testimages/testorig.ppm",
    md5: "2540287b79d913f91665e660303ab2c8",
  },
  {
    program: "djpeg",
    args: ["-dct", "fast"],
    output: "testout_422_ifast.ppm",
    input: "testout_422_ifast_opt.jpg",
    md5: "35bd6b3f833bad23de82acea847129fa",
  },
  {
    program: "cjpeg",
    args: ["-sample", "1x2", "-dct", "int"],
    output: "testout_440_islow.jpg",
    input: "testimages/testorig.ppm",
    md5: "538bc02bd4b4658fd85de6ece6cbeda6",
  },
  {
    program: "djpeg",
    args: ["-dct", "int"],
    output: "testout_440_islow.ppm",
    input: "testout_440_islow.jpg",
    md5: "11e7eab7ef7ef3276934bb7e7b6bb377",
  },
  {
    program: "djpeg",
    args: ["-dct", "fast", "-nosmooth"],
    output: "testout_422m_ifast.ppm",
    input: "testout_422_ifast_opt.jpg",
    md5: "8dbc65323d62cca7c91ba02dd1cfa81d",
  },
  {
    program: "cjpeg",
    args: ["-sample", "2x2", "-quality", "100", "-dct", "fast", "-scans", "testimages/test.scan"],
    output: "testout_420_q100_ifast_prog.jpg",
    input: "testimages/testorig.ppm",
    md5: "0ba15f9dab81a703505f835f9dbbac6d",
  },
  {
    program: "djpeg",
    args: ["-dct", "fast"],
    output: "testout_420_q100_ifast.ppm",
    input: "testout_420_q100_ifast_prog.jpg",
    md5: "5a732542015c278ff43635e473a8a294",
  },
  {
    program: "djpeg",
    args: ["-dct", "fast", "-nosmooth"],
    output: "testout_420m_q100_ifast.ppm",
    input: "testout_420_q100_ifast_prog.jpg",
    md5: "ff692ee9323a3b424894862557c092f1",
  },
  {
    program: "cjpeg",
    args: ["-gray", "-dct", "int"],
    output: "testout_gray_islow.jpg",
    input: "testimages/testorig.ppm",
    md5: "72b51f894b8f4a10b3ee3066770aa38d",
  },
  {
    program: "djpeg",
    args: ["-dct", "int"],
    output: "testout_gray_islow.ppm",
    input: "testout_gray_islow.jpg",
    md5: "8d3596c56eace32f205deccc229aa5ed",
  },
  {
    program: "djpeg",
    args: ["-dct", "int", "-rgb"],
    output: "testout_gray_islow_rgb.ppm",
    input: "testout_gray_islow.jpg",
    md5: "116424ac07b79e5e801f00508eab48ec",
  },
  {
    program: "cjpeg",
    args: ["-sample", "2x2", "-smooth", "1", "-dct", "int", "-opt"],
    output: "testout_420s_ifast_opt.jpg",
    input: "testimages/testorig.ppm",
    md5: "388708217ac46273ca33086b22827ed8",
  },
]

/** djpeg's -icc output from the first decode, checked by upstream's rgb-islow-icc-cmp case. */
const ICC_OUTPUT = { path: "testout_rgb_islow.icc", md5: "b06a39d730129122e85c1363ed1bbc9e" }

async function md5Of(context: LibraryTestContext, path: string): Promise<string> {
  const bytes = await context.runtime.filesystem.readFile(`${context.directory}/${path}`)
  assert.ok(bytes, `${path} was not written`)
  return createHash("md5").update(bytes).digest("hex")
}

export default (async (context) => {
  for (const options of TJUNITTEST_CASES) {
    const result = await context.run("tjunittest", options)
    assert.equal(result.code, 0, `tjunittest ${options.join(" ")}: ${result.stderr}`)
  }
  for (const test of BIT_TESTS) {
    const args = test.args.concat("-outfile", test.output, test.input)
    const result = await context.run(test.program, args)
    assert.equal(result.code, 0, `${test.program} ${args.join(" ")}: ${result.stderr}`)
    assert.equal(await md5Of(context, test.output), test.md5, `${test.output} digest`)
  }
  assert.equal(await md5Of(context, ICC_OUTPUT.path), ICC_OUTPUT.md5, `${ICC_OUTPUT.path} digest`)
}) satisfies LibraryTest
