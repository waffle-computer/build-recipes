import assert from "node:assert/strict"
import type { LibraryTest, LibraryTestContext } from "../../scripts/recipe.ts"

/**
 * pngvalid option sets registered as upstream CTest cases, except `--size --progressive-read`.
 * That case frees its saved images recursively at exit: store_freefile
 * (contrib/libtests/pngvalid.c:866) nests about 15,000 frames and needs 3-4 MB of engine stack.
 * A Worker's stack is fixed at about 4 MB, so the recursion overflows intermittently.
 */
const PNGVALID_CASES: readonly (readonly string[])[] = [
  ["--gamma-16-to-8"],
  ["--gamma-alpha-mode"],
  ["--gamma-background"],
  ["--gamma-alpha-mode", "--expand16"],
  ["--gamma-background", "--expand16"],
  ["--gamma-transform", "--expand16"],
  ["--gamma-sbit"],
  ["--gamma-threshold"],
  ["--gamma-transform"],
  ["--standard", "--progressive-read", "--interlace"],
  ["--standard", "--progressive-read"],
  ["--standard"],
  ["--transform"],
]

/** pngunknown chunk policies registered as upstream CTest cases, each run on pngtest.png. */
const PNGUNKNOWN_CASES = [
  ["default=discard"],
  ["default=discard", "IDAT=save"],
  ["default=if-safe"],
  ["bKGD=save", "cHRM=save", "gAMA=save", "all=discard", "iCCP=save", "sBIT=save", "sRGB=save"],
  ["default=save"],
  ["sTER=if-safe"],
  ["vpAg=if-safe"],
]

async function expectPass(context: LibraryTestContext, program: string, args: readonly string[]) {
  const result = await context.run(program, args)
  assert.equal(result.code, 0, `${program} ${args.join(" ")}: ${result.stderr}`)
}

export default (async (context) => {
  const png3 = context.listTestFiles("testpngs/png-3").filter((name) => name.endsWith(".png"))
  const pngsuite = context
    .listTestFiles("pngsuite")
    .filter((name) => name.endsWith(".png"))
    .map((name) => `pngsuite/${name}`)

  const images = context
    .listTestFiles("testpngs")
    .filter((name) => name.endsWith(".png"))
    .map((name) => `testpngs/${name}`)

  await expectPass(context, "pngtest", ["pngtest.png"])
  await expectPass(
    context,
    "pngtest",
    png3.map((name) => `testpngs/png-3/${name}`),
  )
  await expectPass(context, "pnggetset", [])
  for (const options of PNGVALID_CASES) await expectPass(context, "pngvalid", options)

  await expectPass(context, "pngstest", ["--log"].concat(images))
  await expectPass(context, "pngstest", ["--stdio", "testpngs/rgb-alpha-8-sRGB.png"])
  await expectPass(context, "pngstest", [
    "--stride-extra",
    "33000",
    "testpngs/rgb-alpha-16-linear.png",
  ])
  await expectPass(context, "pngstest", ["--negative-stride"].concat(images))
  await expectPass(context, "pngstest", ["--negative-stride", "--stride-extra", "7"].concat(images))

  for (const policy of PNGUNKNOWN_CASES) {
    await expectPass(context, "pngunknown", ["--strict"].concat(policy, "pngtest.png"))
  }
  await expectPass(context, "pngimage", ["--list-combos", "--log"].concat(pngsuite))
  await expectPass(context, "pngimage", ["--exhaustive", "--list-combos", "--log"].concat(pngsuite))
}) satisfies LibraryTest
