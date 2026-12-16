import assert from "node:assert/strict"
import type { LibraryTest, LibraryTestContext } from "../../scripts/recipe.ts"

/** pngvalid option sets registered as upstream CTest cases. */
const PNGVALID_CASES = [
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
  ["--size", "--progressive-read"],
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

  await expectPass(context, "pngtest", ["pngtest.png"])
  await expectPass(
    context,
    "pngtest",
    png3.map((name) => `testpngs/png-3/${name}`),
  )
  await expectPass(context, "pnggetset", [])
  for (const options of PNGVALID_CASES) await expectPass(context, "pngvalid", options)

  for (const policy of PNGUNKNOWN_CASES) {
    await expectPass(context, "pngunknown", ["--strict"].concat(policy, "pngtest.png"))
  }
  await expectPass(context, "pngimage", ["--list-combos", "--log"].concat(pngsuite))
  await expectPass(context, "pngimage", ["--exhaustive", "--list-combos", "--log"].concat(pngsuite))
}) satisfies LibraryTest
