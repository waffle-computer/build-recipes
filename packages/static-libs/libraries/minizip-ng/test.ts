import assert from "node:assert/strict"
import type { LibraryTest, LibraryTestContext } from "../../scripts/recipe.ts"

/**
 * Upstream's CTest CLI matrix for a zlib-only build (create_compress_tests, unzip-tiny, gz/ungz).
 * Upstream zips test.c and test.h, which the 4.0.10 release no longer ships, so the matrix zips
 * the remaining test inputs and also checks extracted bytes, not just exit codes.
 */
const ENTRIES = ["empty.txt", "random.bin", "uniform.bin"]
const APPENDED = "single.txt"
const ERASED = "random.bin"
const METHODS = [
  { name: "raw", flag: "-0" },
  { name: "deflate", flag: "-9" },
]
/**
 * Appending to an archive with a compressed central directory (`-z`) drops the earlier entries
 * on native builds too; upstream only checks exit codes there, so this matrix does the same.
 */
const VARIANTS = [
  { name: "generic", args: [] as string[], appendKeepsEntries: true },
  { name: "span", args: ["-k", "1024"], appendKeepsEntries: true },
  { name: "zipcd", args: ["-z"], appendKeepsEntries: false },
]
const decoder = new TextDecoder()

async function minizip(context: LibraryTestContext, args: readonly string[]) {
  const result = await context.run("minizip", args)
  assert.equal(
    result.code,
    0,
    `minizip ${args.join(" ")}: ${decoder.decode(result.stdout)}${result.stderr}`,
  )
  return decoder.decode(result.stdout)
}

async function assertExtracted(context: LibraryTestContext, dir: string, names: readonly string[]) {
  const read = (path: string) => context.runtime.filesystem.readFile(`${context.directory}/${path}`)
  for (const name of names)
    assert.deepEqual(await read(`${dir}/${name}`), await read(name), `${dir}/${name}`)
}

async function compressTests(
  context: LibraryTestContext,
  method: (typeof METHODS)[number],
  variant: (typeof VARIANTS)[number],
) {
  const name = `${method.name}-${variant.name}`
  const zip = `${name}.zip`
  await minizip(context, [method.flag, "-o"].concat(variant.args, [zip], ENTRIES))
  const listing = await minizip(context, ["-l"].concat(variant.args, [zip]))
  for (const entry of ENTRIES) assert.ok(listing.includes(entry), `${zip} lists ${entry}`)
  await minizip(context, ["-x", "-o"].concat(variant.args, ["-d", `${name}-unzip`, zip]))
  await assertExtracted(context, `${name}-unzip`, ENTRIES)
  await minizip(context, [method.flag, "-a"].concat(variant.args, [zip, APPENDED]))
  await minizip(context, ["-x", "-o"].concat(variant.args, ["-d", `${name}-append`, zip]))
  await minizip(context, ["-o", "-e", zip, ERASED])
  await minizip(context, ["-x", "-o"].concat(variant.args, ["-d", `${name}-erase`, zip]))
  if (!variant.appendKeepsEntries) return
  await assertExtracted(context, `${name}-append`, ENTRIES.concat([APPENDED]))
  const erased = await minizip(context, ["-l"].concat(variant.args, [zip]))
  assert.ok(!erased.includes(ERASED), `${zip} no longer lists ${ERASED}`)
  await assertExtracted(
    context,
    `${name}-erase`,
    ENTRIES.filter((entry) => entry !== ERASED).concat([APPENDED]),
  )
}

export default (async (context) => {
  for (const variant of VARIANTS) {
    // A stored (raw) zip with a compressed central directory is not part of upstream's matrix.
    const methods = variant.name === "zipcd" ? METHODS.filter((m) => m.name !== "raw") : METHODS
    for (const method of methods) await compressTests(context, method, variant)
  }
  await minizip(context, ["-x", "-o", "-d", "unzip-tiny", "tiny.zip"])
  const gz = await context.run("minigzip", ["random.bin"])
  assert.equal(gz.code, 0, decoder.decode(gz.stdout))
  const ungz = await context.run("minigzip", ["-x", "-d", "ungz", "random.bin.gz"])
  assert.equal(ungz.code, 0, decoder.decode(ungz.stdout))
  await assertExtracted(context, "ungz", ["random.bin"])
}) satisfies LibraryTest
