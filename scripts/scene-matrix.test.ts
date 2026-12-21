import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { FAMILY } from "../tools/release-schema.ts"
import { HARDWARE_VERDICT } from "./hardware-qualification-receipt.ts"
import {
  HARDWARE_PROFILE,
  NO_HARDWARE_REQUIREMENT,
  SCENE_MATRIX_SUITE,
  type HardwareRequirement,
} from "./qualification-policy.ts"
import {
  blenderReceiptInput,
  categoryOf,
  digest,
  emitMatrix,
  emitWritten,
  EXCLUDED_SCENE,
  failNative,
  failReference,
  harnessOutput,
  invocation,
  LIMITED_PIXELS,
  LIMITED_SCENE,
  limitedMatrix,
  loseFrame,
  passingMatrix,
  resultOf,
  writeMatrix,
  type FixtureAttribution,
  type FixtureMatrix,
  type FixtureResult,
} from "./scene-matrix-fixture.ts"

const { M1_METAL, PC_NVIDIA_VULKAN } = HARDWARE_PROFILE
const SOURCE_COMMIT = "1".repeat(40)
const OTHER_DIGEST = digest("something else")
const PASSING_SCENE = "hair/strands"

let directory: string
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "scene-matrix-"))
})
afterAll(() => rmSync(directory, { recursive: true, force: true }))

function emit(
  matrix: FixtureMatrix | undefined,
  input: Readonly<Record<string, unknown>>,
  policy?: HardwareRequirement,
) {
  return emitWritten(matrix && writeMatrix(directory, matrix), input, policy)
}

function expectRefused(matrix: FixtureMatrix, message: RegExp): void {
  expect(() => emitMatrix(directory, matrix)).toThrow(message)
}

/** The scene stays in the counts as a failure, and the receipt says `fail`. */
function expectFailed(matrix: FixtureMatrix, failure: RegExp): void {
  const { verdict, suite, failures } = emitMatrix(directory, matrix)
  expect(verdict).toBe(HARDWARE_VERDICT.FAIL)
  expect(suite).toMatchObject({ planned: 4, passed: 3, failed: 1, skipped: [] })
  expect(failures).toHaveLength(1)
  expect(failures[0]).toMatch(failure)
}

describe("scoring a scene matrix", () => {
  test("passes a clean run on both profiles, including a planned native exclusion", () => {
    for (const profile of [PC_NVIDIA_VULKAN, M1_METAL]) {
      const matrix = passingMatrix(profile)
      expect(resultOf(matrix, EXCLUDED_SCENE).native).toBeNull()
      const { verdict, suite } = emitMatrix(directory, matrix)
      expect(verdict).toBe(HARDWARE_VERDICT.PASS)
      expect(suite).toMatchObject({ planned: 4, passed: 4, failed: 0, skipped: [] })
    }
  })

  test("passes a comparison that tolerates a few pixels over the threshold", () => {
    const matrix = passingMatrix(PC_NVIDIA_VULKAN)
    resultOf(matrix, PASSING_SCENE).native!.failingPixels = 2
    expect(emitMatrix(directory, matrix).verdict).toBe(HARDWARE_VERDICT.PASS)
  })

  test("skips an attributed M1 failure without also counting it as passed", () => {
    const matrix = limitedMatrix(directory, M1_METAL)
    const { verdict, suite, failures } = emitMatrix(directory, matrix)
    expect(verdict).toBe(HARDWARE_VERDICT.KNOWN_LIMITATION)
    expect(suite).toMatchObject({ planned: 4, passed: 3, failed: 0 })
    expect(suite.skipped).toEqual([matrix.attributions[0]!.skip])
    expect(failures).toEqual([])
  })

  test("fails a scene that passes one comparison and fails the other", () => {
    for (const fail of [failReference, failNative]) {
      const matrix = passingMatrix(M1_METAL)
      fail(matrix, PASSING_SCENE, 3)
      expectFailed(matrix, /^hair\/strands: differs with no attribution$/)
    }
  })

  test("fails a scene that rendered no frame", () => {
    const matrix = passingMatrix(M1_METAL)
    loseFrame(matrix, PASSING_SCENE)
    expectFailed(matrix, /^hair\/strands: rendered no frame$/)
  })

  test("keeps an unattributed M1 failure blocking beside a valid skip", () => {
    const matrix = limitedMatrix(directory, M1_METAL)
    failNative(matrix, PASSING_SCENE, 1)
    const { verdict, suite } = emitMatrix(directory, matrix)
    expect(verdict).toBe(HARDWARE_VERDICT.FAIL)
    expect(suite).toMatchObject({ planned: 4, passed: 2, failed: 1 })
    expect(suite.skipped).toHaveLength(1)
  })

  test("never skips on RTX or on another adapter under the M1 profile", () => {
    const rtx = limitedMatrix(directory, PC_NVIDIA_VULKAN)
    expectRefused(rtx, /attributions are unused: hair\/curls/)
    rtx.attributions = []
    expectFailed(rtx, /^hair\/curls: differs$/)

    const matrix = limitedMatrix(directory, M1_METAL)
    const { page, worker } = matrix.harness.matrix!.summary.adapter
    const architecture = "metal-4"
    page.architecture = architecture
    worker.architecture = architecture
    const input = blenderReceiptInput(M1_METAL, SOURCE_COMMIT)
    const adapter = { ...input.adapter, architecture }
    matrix.attributions[0]!.run.adapter.architecture = architecture
    expect(() => emit(matrix, { ...input, adapter })).toThrow(
      /attributions are unused: hair\/curls/,
    )
  })

  test("never skips a scene that the inventory excludes from native comparison", () => {
    const matrix = passingMatrix(M1_METAL)
    failReference(matrix, EXCLUDED_SCENE, LIMITED_PIXELS)
    expectFailed(matrix, /^integrator\/volume_ray: differs from the reference/)

    matrix.attributions = limitedMatrix(directory, M1_METAL).attributions
    matrix.attributions[0]!.skip.test = EXCLUDED_SCENE
    expectRefused(matrix, /attributions are unused: integrator\/volume_ray/)
  })
})

describe("attributions that do not match the scored run", () => {
  const cases: readonly [
    string,
    RegExp,
    (record: FixtureAttribution, scored: FixtureResult, matrix: FixtureMatrix) => void,
  ][] = [
    ["one unattributed pixel", /pixel coverage/, ({ skip }) => (skip.native.attributedPixels -= 1)],
    [
      "an unattributed pixel on the passing side",
      /pixel coverage/,
      ({ skip }, scored) => {
        skip.reference.failingPixels = 1
        scored.reference.failingPixels = 1
      },
    ],
    [
      "a changed native baseline",
      /native comparison/,
      (_, scored) => (scored.native!.image = OTHER_DIGEST),
    ],
    [
      "one more failing pixel in the scored run",
      /native comparison/,
      (_, scored, { harness }) => {
        const pixels = LIMITED_PIXELS + 1
        const [failure] = harness.matrix!.summary.categories[0]!.vsNative526.failedTests
        failure!.overThreshold = `${pixels} pixels (0.45%) over 0.015686275`
        scored.native!.failingPixels = pixels
      },
    ],
    [
      "a native verdict that disagrees with the scored run",
      /native comparison/,
      ({ skip }) => (skip.native.passed = true),
    ],
    [
      "a changed reference",
      /reference comparison/,
      (_, scored) => (scored.reference.image = OTHER_DIGEST),
    ],
    [
      "a reference that now fails",
      /reference comparison/,
      (_, { scene }, matrix) => failReference(matrix, scene, 5),
    ],
    ["a different frame", /scored image/, (_, scored) => (scored.image = OTHER_DIGEST)],
    ["an edited scene file", /scene file/, (record) => (record.sceneSha256 = OTHER_DIGEST)],
    ["another limitation", /limitation/, ({ skip }) => (skip.limitation = "sampler-stripe")],
    ["a capture from an older build", /run/, ({ run }) => (run.wasmSha256 = OTHER_DIGEST)],
    ["another browser", /run/, ({ run }) => (run.browser.version = "160.0.0.0")],
    ["another adapter", /run/, ({ run }) => (run.adapter.description = "Apple M2")],
  ]
  for (const [name, mismatch, change] of cases) {
    test(`fails the scene for ${name}`, () => {
      const matrix = limitedMatrix(directory, M1_METAL)
      change(matrix.attributions[0]!, resultOf(matrix, LIMITED_SCENE), matrix)
      const pattern = new RegExp(`^hair/curls: attribution does not match: ${mismatch.source}$`)
      expectFailed(matrix, pattern)
    })
  }

  test("refuses an attribution whose scene passes, is unplanned or is listed twice", () => {
    const passing = passingMatrix(M1_METAL)
    passing.attributions = limitedMatrix(directory, M1_METAL).attributions
    expectRefused(passing, /attributions are unused: hair\/curls/)

    const unplanned = limitedMatrix(directory, M1_METAL)
    unplanned.attributions[0]!.skip.test = "hair/gone"
    expectRefused(unplanned, /attributions are unused: hair\/gone/)

    const repeated = limitedMatrix(directory, M1_METAL)
    repeated.attributions.push(repeated.attributions[0]!)
    expectRefused(repeated, /attributions contains duplicate scene "hair\/curls"/)
  })

  test("refuses a changed, missing or uncontained evidence archive", () => {
    const changed = limitedMatrix(directory, M1_METAL)
    changed.attributions[0]!.skip.evidence.sha256 = OTHER_DIGEST
    expectRefused(changed, /captures\/hair-curls\.tar has a different digest/)
    const missing = limitedMatrix(directory, M1_METAL)
    missing.attributions[0]!.skip.evidence.file = "captures/gone.tar"
    expectRefused(missing, /ENOENT/)
    for (const file of ["/captures/hair-curls.tar", "../hair-curls.tar", "a/../../b.tar"]) {
      const escaped = limitedMatrix(directory, M1_METAL)
      escaped.attributions[0]!.skip.evidence.file = file
      expectRefused(escaped, /must be a plain relative path/)
    }
  })
})

describe("runs that cannot be scored", () => {
  const cases: readonly [string, RegExp, (matrix: FixtureMatrix) => void][] = [
    [
      "a rendered scene with no result",
      /"hair\/strands" rendered a frame that has no result/,
      (matrix) => {
        matrix.results = matrix.results.filter(({ scene }) => scene !== PASSING_SCENE)
      },
    ],
    [
      "a result for a scene that the harness recorded without a frame",
      /"hair\/strands" has a result but the harness recorded noOutput/,
      (matrix) => {
        const stale = resultOf(matrix, PASSING_SCENE)
        loseFrame(matrix, PASSING_SCENE)
        matrix.results.push(stale)
      },
    ],
    [
      "a native pixel count that the harness did not record",
      /"hair\/strands" has 0 native failing pixels but the harness recorded 162/,
      (matrix) => {
        failNative(matrix, PASSING_SCENE, 162)
        resultOf(matrix, PASSING_SCENE).native!.failingPixels = 0
      },
    ],
    [
      "an outcome stated by the document",
      /unknown field "passed"/,
      (matrix) => {
        Object.assign(resultOf(matrix, PASSING_SCENE).native!, { passed: true })
      },
    ],
    [
      "a duplicate standing in for a missing scene",
      /results contains duplicate scene "hair\/curls"/,
      (matrix) => {
        resultOf(matrix, PASSING_SCENE).scene = LIMITED_SCENE
      },
    ],
    [
      "a result that was not planned",
      /results contain unplanned scenes: hair\/extra/,
      (matrix) => {
        matrix.results.push({ ...resultOf(matrix, PASSING_SCENE), scene: "hair/extra" })
      },
    ],
    [
      "a missing native score on an eligible scene",
      /"hair\/strands" is eligible for native comparison but has no native score/,
      (matrix) => {
        resultOf(matrix, PASSING_SCENE).native = null
      },
    ],
    [
      "a native score on an excluded scene",
      /"integrator\/volume_ray" has a native score but the inventory excludes it/,
      (matrix) => {
        resultOf(matrix, EXCLUDED_SCENE).native = resultOf(matrix, PASSING_SCENE).native
      },
    ],
    [
      "a failed comparison with no failing pixels",
      /reference failed with no failing pixels/,
      (matrix) => failReference(matrix, PASSING_SCENE, 0),
    ],
    [
      "a harness summary with a category missing",
      /harness outcomes are missing planned scenes: integrator\/backface,integrator\/volume_ray/,
      (matrix) => {
        const { summary, telemetry } = matrix.harness.matrix!
        summary.categories.pop()
        telemetry.pop()
      },
    ],
    [
      "an outcome for a scene that was not planned",
      /harness outcomes contain unplanned scenes: hair\/extra/,
      (matrix) => {
        const { summary, telemetry } = matrix.harness.matrix!
        const extra = structuredClone(categoryOf(matrix))
        extra.vsReference.passedTests = ["extra"]
        extra.vsReference.passed = 1
        Object.assign(extra.vsNative526, { compared: 0, passed: 0, missingNative: 1 })
        extra.telemetry.invocations = 1
        summary.categories.push(extra)
        telemetry.push(invocation("hair", ["extra"]))
      },
    ],
    [
      "one harness directory supplied twice",
      /harness contains duplicate scene "hair\/curls"/,
      (matrix) => {
        matrix.harness.again = structuredClone(matrix.harness.matrix!)
      },
    ],
    [
      "an inventory that is not grouped by category",
      /inventory must be a JSON object/,
      (matrix) => {
        Object.assign(matrix, { inventory: ["hair/curls"] })
      },
    ],
    [
      "a run with no attribution list",
      /attributions must be an array/,
      (matrix) => {
        Object.assign(matrix, { attributions: undefined })
      },
    ],
    [
      "another input format",
      /schema mismatch/,
      (matrix) => {
        matrix.schema = "waffle-scene-matrix/0"
      },
    ],
    [
      "an unknown field",
      /unknown field "notes"/,
      (matrix) => {
        Object.assign(matrix, { notes: "looked fine" })
      },
    ],
    [
      "another browser",
      /run is not the run this receipt describes/,
      (matrix) => {
        matrix.run = { ...matrix.run, browser: { name: "chromium", version: "160.0.0.0" } }
      },
    ],
    [
      "another profile",
      /run is not the run this receipt describes/,
      (matrix) => {
        matrix.run = { ...matrix.run, profile: M1_METAL }
      },
    ],
  ]
  for (const [name, message, change] of cases) {
    test(`refuses ${name}`, () => {
      const matrix = passingMatrix(PC_NVIDIA_VULKAN)
      change(matrix)
      const input = blenderReceiptInput(PC_NVIDIA_VULKAN, SOURCE_COMMIT)
      expect(() => emit(matrix, input)).toThrow(message)
    })
  }

  test("refuses an inventory that is not the full plan, and prints its digest", () => {
    const changes: readonly ((matrix: FixtureMatrix) => void)[] = [
      // The whole category disappears from the plan, the harness output and the results.
      (matrix) => {
        delete matrix.inventory.hair
        const { summary, telemetry } = matrix.harness.matrix!
        summary.categories.shift()
        telemetry.splice(0, 2)
        matrix.results = matrix.results.filter(({ scene }) => !scene.startsWith("hair/"))
      },
      // The scene stays, but loses its native eligibility together with its native score.
      (matrix) => {
        matrix.inventory.hair!.native = ["curls"]
        resultOf(matrix, PASSING_SCENE).native = null
      },
      (matrix) => matrix.inventory.hair!.waffle.push("extra"),
      (matrix) => matrix.inventory.hair!.native.push("extra"),
      (matrix) => matrix.inventory.hair!.waffle.push("curls"),
      (matrix) => {
        matrix.inventory = {}
      },
    ]
    for (const change of changes) {
      const matrix = passingMatrix(PC_NVIDIA_VULKAN)
      change(matrix)
      expectRefused(
        matrix,
        /inventory is not the full plan in the hardware policy: its digest is [0-9a-f]{64}, expected [0-9a-f]{64}$/,
      )
    }
  })

  test("accepts the plan in any order, and one harness directory per category", () => {
    const matrix = passingMatrix(M1_METAL)
    const { hair, integrator } = matrix.inventory
    matrix.inventory = {
      integrator: integrator!,
      hair: { waffle: hair!.waffle.toReversed(), native: hair!.native.toReversed() },
    }
    const { summary, telemetry } = matrix.harness.matrix!
    matrix.harness = {
      "scene-hair": harnessOutput(M1_METAL, telemetry.slice(0, 2), summary.categories.slice(0, 1)),
      "scene-integrator": harnessOutput(M1_METAL, telemetry.slice(2), summary.categories.slice(1)),
    }
    expect(emitMatrix(directory, matrix).verdict).toBe(HARDWARE_VERDICT.PASS)
  })
})

describe("what emit accepts beside the matrix", () => {
  const input = blenderReceiptInput(M1_METAL, SOURCE_COMMIT)

  test("requires the matrix run and refuses hand-supplied scene totals", () => {
    expect(() => emit(undefined, input)).toThrow(/blender requires --matrix <path>/)
    const totals = { name: SCENE_MATRIX_SUITE, planned: 4, passed: 4, failed: 0, skipped: [] }
    const supplied = { ...input, suites: input.suites.concat(totals) }
    for (const matrix of [undefined, passingMatrix(M1_METAL)]) {
      expect(() => emit(matrix, supplied)).toThrow(/supplies totals for "eevee-render"/)
    }
  })

  test("refuses a supplied verdict, and a matrix for a family without the suite", () => {
    const verdict = HARDWARE_VERDICT.PASS
    expect(() => emit(passingMatrix(M1_METAL), { ...input, verdict })).toThrow(
      /unknown field "verdict"/,
    )
    const awk = { ...input, family: FAMILY.AWK }
    expect(() => emit(passingMatrix(M1_METAL), awk, NO_HARDWARE_REQUIREMENT)).toThrow(
      /awk has no "eevee-render" suite for --matrix/,
    )
  })

  test("refuses a skip handed to another suite", () => {
    const matrix = limitedMatrix(directory, M1_METAL)
    const [first, ...rest] = input.suites
    const smuggled = { ...first!, planned: 11, skipped: [matrix.attributions[0]!.skip] }
    expect(() => emit(matrix, { ...input, suites: [smuggled, ...rest] })).toThrow(
      /skips tests in "gui-first-light" that no known limitation covers/,
    )
  })
})
