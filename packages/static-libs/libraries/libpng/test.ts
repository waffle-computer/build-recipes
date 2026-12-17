import assert from "node:assert/strict"
import type { LibraryTest, LibraryTestContext } from "../../scripts/recipe.ts"

/** pngvalid option sets registered as upstream CTest cases. */
const UPSTREAM_PNGVALID_CASES: readonly (readonly string[])[] = [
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

/**
 * Upstream pngvalid cases left out. `--size` frees its saved-image list recursively at exit
 * (contrib/libtests/pngvalid.c:866, store_freefile), about 15,360 nested Wasm frames. A Worker's
 * engine stack is fixed at about 4 MB (native Linux has 8 MB), so whether that recursion fits
 * depends on when the engine tiers the function up, and the case cannot pass reliably.
 */
const EXCLUDED_PNGVALID_CASES: readonly (readonly string[])[] = [["--size", "--progressive-read"]]

const PNGVALID_CASES = UPSTREAM_PNGVALID_CASES.filter(
  (options) =>
    !EXCLUDED_PNGVALID_CASES.some((excluded) => excluded.join(" ") === options.join(" ")),
)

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
