import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { CONSUMER_PROGRAM, type LibraryTest } from "../../scripts/recipe.ts"

/**
 * Blender 5.2.6's OCIO config, copied unmodified from its source release. Only the config is
 * kept: the checked transforms read no LUT files. It is test input only and is not part of the
 * library's recipe tree, so no corresponding-source archive carries it. The `.license` file
 * beside it records its license; the config's header points at an `ocio-license.txt` that the
 * release does not include.
 */
export const BLENDER_CONFIG = {
  file: resolve(import.meta.dirname, "../../fixtures/opencolorio/blender-5.2.6-config.ocio"),
  sha256: "f10891fc7d34e78e71b535e3f92b3c612177320f990641283247cb84bb8d62ad",
  archive: "https://download.blender.org/source/blender-5.2.6.tar.xz",
  archiveSha256: "6f828baa187631f2ac16652cc9c03bde9628ea02c7cf4991ecbeef8f7cf3daea",
  archiveBytes: 93_709_660,
  archivePath: "blender-5.2.6/release/datafiles/colormanagement/config.ocio",
} as const

const CONFIG_NAME = "config.ocio"
const RGB_CHANNELS = 3
const GREY_RAMP = [0, 0.001, 0.18, 0.5, 1]
/** The config's active_displays, in order. */
const DISPLAYS = ["sRGB", "Display P3", "Rec.1886", "Rec.2020", "Rec.2100-PQ", "Rec.2100-HLG"]
/** OCIO evaluates in float32. */
const TOLERANCE = 2e-5

type Matrix3 = readonly [readonly number[], readonly number[], readonly number[]]

/** XYZ (D65) to linear RGB, as the config's MatrixTransforms state them. */
const XYZ_TO_REC709: Matrix3 = [
  [3.2409699, -1.5373832, -0.4986108],
  [-0.9692436, 1.8759675, 0.0415551],
  [0.0556301, -0.203977, 1.0569715],
]
const XYZ_TO_REC2020: Matrix3 = [
  [1.7166512, -0.3556708, -0.2533663],
  [-0.6666844, 1.6164812, 0.0157685],
  [0.0176399, -0.0427706, 0.9421031],
]

const decoder = new TextDecoder()

/** IEC 61966-2-1 encoding: the config's inverse ExponentWithLinear (gamma 2.4, offset 0.055). */
function srgbEncode(linear: number): number {
  if (linear <= 0.0031308) return 12.92 * linear
  return 1.055 * linear ** (1 / 2.4) - 0.055
}

function invert([[a, b, c], [d, e, f], [g, h, i]]: Matrix3): Matrix3 {
  const cofactors = [e * i - f * h, f * g - d * i, d * h - e * g]
  const det = a * cofactors[0] + b * cofactors[1] + c * cofactors[2]
  return [
    [cofactors[0] / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [cofactors[1] / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [cofactors[2] / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ]
}

function multiply(left: Matrix3, right: Matrix3): Matrix3 {
  const row = (r: readonly number[]) =>
    [0, 1, 2].map((column) => r.reduce((sum, value, k) => sum + value * right[k][column], 0))
  return [row(left[0]), row(left[1]), row(left[2])]
}

/** Each primary in turn, as the consumer pushes them through: the matrix's columns. */
function primariesThrough(matrix: Matrix3): number[] {
  return [0, 1, 2].flatMap((column) => matrix.map((row) => row[column]))
}

function assertClose(actual: readonly number[], expected: readonly number[], label: string) {
  assert.equal(actual.length, expected.length, `${label} channel count`)
  for (const [index, value] of actual.entries()) {
    const delta = Math.abs(value - expected[index])
    assert.ok(delta <= TOLERANCE, `${label}[${index}] = ${value}, expected ${expected[index]}`)
  }
}

function greyPixels(encode: (value: number) => number): number[] {
  return GREY_RAMP.flatMap((value) => [encode(value), encode(value), encode(value)])
}

function parseReport(stdout: string): ReadonlyMap<string, string> {
  return new Map(
    stdout
      .trim()
      .split("\n")
      .map((line) => {
        const space = line.indexOf(" ")
        return [line.slice(0, space), line.slice(space + 1)] as const
      }),
  )
}

function numbers(report: ReadonlyMap<string, string>, key: string): number[] {
  const line = report.get(key)
  assert.ok(line !== undefined, `consumer printed no ${key} line`)
  return line.split(" ").map(Number)
}

async function checkBlenderConfig(context: Parameters<LibraryTest>[0]): Promise<void> {
  const config = readFileSync(BLENDER_CONFIG.file)
  const digest = createHash("sha256").update(config).digest("hex")
  assert.equal(digest, BLENDER_CONFIG.sha256, `${BLENDER_CONFIG.file} differs from Blender 5.2.6`)
  await context.runtime.filesystem.writeFile(`${context.directory}/${CONFIG_NAME}`, config)
  const result = await context.run(CONSUMER_PROGRAM, [CONFIG_NAME])
  const stdout = decoder.decode(result.stdout)
  assert.equal(result.code, 0, `${CONSUMER_PROGRAM}: ${stdout}${result.stderr}`)
  const report = parseReport(stdout)
  assert.equal(report.get("version"), "2.5")
  assert.equal(report.get("displays"), DISPLAYS.map((name) => `[${name}]`).join(" "))
  assert.equal(report.get("scene_linear"), "[Linear Rec.709]")
  assertClose(numbers(report, "srgb"), greyPixels(srgbEncode), "Linear Rec.709 to sRGB")
  assertClose(numbers(report, "standard"), greyPixels(srgbEncode), "sRGB display, Standard view")
  const rec709ToRec2020 = multiply(XYZ_TO_REC2020, invert(XYZ_TO_REC709))
  assertClose(numbers(report, "rec2020"), primariesThrough(rec709ToRec2020), "Rec.709 to Rec.2020")
  const aces = numbers(report, "aces2")
  for (const [index, value] of aces.entries()) {
    assert.ok(value >= 0 && value <= 1, `ACES 2.0 view output ${value} is a display value`)
    if (index < RGB_CHANNELS) continue
    const darker = aces[index - RGB_CHANNELS]
    assert.ok(value > darker, "ACES 2.0 view keeps the grey ramp ordered")
  }
}

export default (async (context) => {
  for (const program of ["test_utils", "test_cpu"]) {
    const result = await context.run(program, [])
    assert.equal(result.code, 0, `${program}: ${decoder.decode(result.stdout)}${result.stderr}`)
  }
  await checkBlenderConfig(context)
}) satisfies LibraryTest
