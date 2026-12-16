import assert from "node:assert/strict"
import { CONSUMER_PROGRAM, type LibraryTest } from "../../scripts/recipe.ts"
import { fontFixture, GLYPH_COUNT } from "./font-fixture.ts"

const decoder = new TextDecoder()
const FONT_FILES = { ttf: "font.ttf", gzip: "font.ttf.gz", woff2: "font.woff2" } as const
const REPORT = /^(ttf|gzip|woff2) glyphs=(\d+) width=(\d+) rows=(\d+) ink=(\d+)$/

export default (async ({ runtime, directory, run }) => {
  const fixture = fontFixture()
  for (const [format, name] of Object.entries(FONT_FILES)) {
    await runtime.filesystem.writeFile(
      `${directory}/${name}`,
      fixture[format as keyof typeof FONT_FILES],
    )
  }
  const result = await run(CONSUMER_PROGRAM, Object.values(FONT_FILES))
  const stdout = decoder.decode(result.stdout)
  assert.equal(result.code, 0, `${CONSUMER_PROGRAM}: ${stdout}${result.stderr}`)
  const lines = stdout.trim().split("\n")
  assert.equal(lines[0], "freetype 2.13.3")
  const reports = lines.slice(1).map((line) => {
    const match = REPORT.exec(line)
    assert.ok(match, `unexpected consumer output: ${line}`)
    return { format: match[1], glyphs: Number(match[2]), bitmap: match.slice(3).join(" ") }
  })
  assert.deepEqual(
    reports.map((report) => report.format),
    Object.keys(FONT_FILES),
  )
  const [plain] = reports
  assert.ok(plain && Number(plain.bitmap.split(" ")[2]) > 0, "the glyph renders with ink")
  for (const report of reports) {
    assert.equal(report.glyphs, GLYPH_COUNT, `${report.format} glyph count`)
    assert.equal(report.bitmap, plain.bitmap, `${report.format} renders like the plain font`)
  }
}) satisfies LibraryTest
