import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { FAMILY } from "../tools/release-schema.ts"
import { emitHardwareReceipt, HARDWARE_VERDICT } from "./hardware-qualification-receipt.ts"
import {
  BLENDER_HARDWARE_GL_CHECKS,
  BLENDER_HARDWARE_SUITES,
  HARDWARE_PROFILE,
  NO_HARDWARE_REQUIREMENT,
  SCENE_MATRIX_SUITE,
  type HardwareProfile,
  type HardwareRequirement,
} from "./qualification-policy.ts"
import {
  blenderReceiptInput,
  digest,
  EXCLUDED_SCENE,
  FIXTURE_POLICY,
  invocation,
  LIMITED_PIXELS,
  LIMITED_SCENE,
  limitedMatrix,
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
  policy: HardwareRequirement = FIXTURE_POLICY,
) {
  return emitWritten(matrix && writeMatrix(directory, matrix), input, policy)
}

function emitWritten(
  matrixPath: string | undefined,
  input: Readonly<Record<string, unknown>>,
  policy: HardwareRequirement = FIXTURE_POLICY,
) {
  return emitHardwareReceipt({
    input: JSON.stringify(input),
    label: "raw.json",
    matrixPath,
    policy,
    glChecks: BLENDER_HARDWARE_GL_CHECKS,
    suites: BLENDER_HARDWARE_SUITES,
  })
}

function emitMatrix(matrix: FixtureMatrix) {
  const profile = matrix.run.profile as HardwareProfile
  const { receipt, failures } = emit(matrix, blenderReceiptInput(profile, SOURCE_COMMIT))
  const suite = receipt.suites.find(({ name }) => name === SCENE_MATRIX_SUITE)!
  return { verdict: receipt.verdict, suite, failures }
}

function expectRefused(matrix: FixtureMatrix, message: RegExp): void {
  expect(() => emitMatrix(matrix)).toThrow(message)
}

/** The scene stays in the counts as a failure, and the receipt says `fail`. */
function expectFailed(matrix: FixtureMatrix, failure: RegExp): void {
  const { verdict, suite, failures } = emitMatrix(matrix)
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
      const { verdict, suite } = emitMatrix(matrix)
      expect(verdict).toBe(HARDWARE_VERDICT.PASS)
      expect(suite).toMatchObject({ planned: 4, passed: 4, failed: 0, skipped: [] })
    }
  })

  test("passes a comparison that tolerates a few pixels over the threshold", () => {
    const matrix = passingMatrix(PC_NVIDIA_VULKAN)
    resultOf(matrix, PASSING_SCENE).native!.failingPixels = 2
    expect(emitMatrix(matrix).verdict).toBe(HARDWARE_VERDICT.PASS)
  })

  test("skips an attributed M1 failure without also counting it as passed", () => {
    const matrix = limitedMatrix(directory, M1_METAL)
    const { verdict, suite, failures } = emitMatrix(matrix)
    expect(verdict).toBe(HARDWARE_VERDICT.KNOWN_LIMITATION)
    expect(suite).toMatchObject({ planned: 4, passed: 3, failed: 0 })
    expect(suite.skipped).toEqual([matrix.attributions[0]!.skip])
    expect(failures).toEqual([])
  })

  test("fails a scene that passes one comparison and fails the other", () => {
    for (const compared of ["reference", "native"] as const) {
      const matrix = passingMatrix(M1_METAL)
      const comparison = resultOf(matrix, PASSING_SCENE)[compared]!
      Object.assign(comparison, { passed: false, failingPixels: 3 })
      expectFailed(matrix, /^hair\/strands: differs with no attribution$/)
    }
  })

  test("fails a scene that rendered no frame", () => {
    const matrix = passingMatrix(M1_METAL)
    Object.assign(resultOf(matrix, PASSING_SCENE), { image: null, reference: null, native: null })
    matrix.telemetry.matrix![1]!.outputFiles = ["/run/opengl/tmp_curls0001.png"]
    expectFailed(matrix, /^hair\/strands: rendered no frame$/)
  })

  test("keeps an unattributed M1 failure blocking beside a valid skip", () => {
    const matrix = limitedMatrix(directory, M1_METAL)
    Object.assign(resultOf(matrix, PASSING_SCENE).native!, { passed: false, failingPixels: 1 })
    const { verdict, suite } = emitMatrix(matrix)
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
    const adapter = { ...matrix.run.adapter, architecture: "metal-4" }
    const input = blenderReceiptInput(M1_METAL, SOURCE_COMMIT)
    matrix.run = { ...matrix.run, adapter }
    matrix.attributions[0]!.run = { ...matrix.attributions[0]!.run, adapter }
    expect(() => emit(matrix, { ...input, adapter: { ...adapter, limits: {} } })).toThrow(
      /attributions are unused: hair\/curls/,
    )
  })

  test("never skips a scene that the inventory excludes from native comparison", () => {
    const matrix = limitedMatrix(directory, M1_METAL)
    const excluded = resultOf(matrix, EXCLUDED_SCENE)
    Object.assign(excluded.reference!, { passed: false, failingPixels: LIMITED_PIXELS })
    matrix.attributions[0]!.skip.test = EXCLUDED_SCENE
    expectRefused(matrix, /attributions are unused: integrator\/volume_ray/)
    matrix.attributions = []
    Object.assign(resultOf(matrix, LIMITED_SCENE).native!, { passed: true })
    expectFailed(matrix, /^integrator\/volume_ray: differs from the reference/)
  })
})

describe("attributions that do not match the scored run", () => {
  const cases: readonly [
    string,
    RegExp,
    (record: FixtureAttribution, scored: FixtureResult) => void,
  ][] = [
    ["one unattributed pixel", /pixel coverage/, ({ skip }) => (skip.native.attributedPixels -= 1)],
    [
      "an unattributed pixel on the passing side",
      /pixel coverage/,
      ({ skip }, scored) => {
        skip.reference.failingPixels = 1
        scored.reference!.failingPixels = 1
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
      (_, scored) => (scored.native!.failingPixels += 1),
    ],
    [
      "a native verdict that disagrees with the scored run",
      /native comparison/,
      ({ skip }) => (skip.native.passed = true),
    ],
    [
      "a changed reference",
      /reference comparison/,
      (_, scored) => (scored.reference!.image = OTHER_DIGEST),
    ],
    [
      "a reference that now fails",
      /reference comparison/,
      (_, scored) => Object.assign(scored.reference!, { passed: false, failingPixels: 5 }),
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
      change(matrix.attributions[0]!, resultOf(matrix, LIMITED_SCENE))
      const pattern = new RegExp(`^hair/curls: attribution does not match: ${mismatch.source}$`)
      expectFailed(matrix, pattern)
    })
  }

  test("refuses an attribution whose scene passes, is unplanned or is listed twice", () => {
    const passing = limitedMatrix(directory, M1_METAL)
    Object.assign(resultOf(passing, LIMITED_SCENE).native!, { passed: true, failingPixels: 0 })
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
      "a scene with no result, such as an omitted timeout",
      /results are missing planned scenes: hair\/strands/,
      (matrix) => {
        matrix.results = matrix.results.filter(({ scene }) => scene !== PASSING_SCENE)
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
      "a missing reference score",
      /"hair\/strands" rendered without a reference score/,
      (matrix) => {
        resultOf(matrix, PASSING_SCENE).reference = null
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
      "a score without a frame",
      /"hair\/strands" has a score but no rendered frame/,
      (matrix) => {
        resultOf(matrix, PASSING_SCENE).image = null
        matrix.telemetry.matrix![1]!.outputFiles = ["/run/opengl/tmp_curls0001.png"]
      },
    ],
    [
      "a written frame that was never scored",
      /"hair\/strands" wrote a frame that was not scored/,
      (matrix) => {
        const lost = { image: null, reference: null, native: null }
        Object.assign(resultOf(matrix, PASSING_SCENE), lost)
      },
    ],
    [
      "a failed comparison with no failing pixels",
      /native failed with no failing pixels/,
      (matrix) => {
        resultOf(matrix, PASSING_SCENE).native!.passed = false
      },
    ],
    [
      "a planned scene that no invocation ran",
      /telemetry are missing planned scenes: integrator\/backface,integrator\/volume_ray/,
      (matrix) => {
        matrix.telemetry.matrix!.pop()
      },
    ],
    [
      "a scene that two invocations ran",
      /telemetry contains duplicate scene "hair\/strands"/,
      (matrix) => {
        matrix.telemetry.matrix!.push(invocation("hair", ["strands"]))
      },
    ],
    [
      "an invocation that lost a counter",
      /matrix\/telemetry\.jsonl:1\.drawDeclined must be a non-negative safe integer/,
      (matrix) => {
        delete matrix.telemetry.matrix![0]!.drawDeclined
      },
    ],
    [
      "an invocation with no timeout flag",
      /matrix\/telemetry\.jsonl:1\.timedOut must be a boolean/,
      (matrix) => {
        delete matrix.telemetry.matrix![0]!.timedOut
      },
    ],
    [
      "an invocation with no exit code",
      /matrix\/telemetry\.jsonl:1\.exitCode must be an integer/,
      (matrix) => {
        matrix.telemetry.matrix![0]!.exitCode = null
      },
    ],
    [
      "an invocation naming something other than a scene file",
      /names "strands", which is not a \.blend file/,
      (matrix) => {
        matrix.telemetry.matrix![1]!.blends = ["curls.blend", "strands"]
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
      "a run other than the receipt's",
      /run is not the run this receipt describes/,
      (matrix) => {
        matrix.run = { ...matrix.run, wasmSha256: OTHER_DIGEST }
      },
    ],
  ]
  for (const [name, message, change] of cases) {
    test(`refuses ${name}`, () => {
      const matrix = passingMatrix(PC_NVIDIA_VULKAN)
      change(matrix)
      expectRefused(matrix, message)
    })
  }

  test("refuses an inventory that is not the full plan, and prints its digest", () => {
    const changes: readonly ((matrix: FixtureMatrix) => void)[] = [
      // The whole category disappears from the plan, the telemetry and the results.
      (matrix) => {
        delete matrix.inventory.hair
        matrix.telemetry.matrix!.splice(1, 1)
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

  test("accepts the plan in any order, and telemetry split over several files", () => {
    const matrix = passingMatrix(M1_METAL)
    const { hair, integrator } = matrix.inventory
    matrix.inventory = {
      integrator: integrator!,
      hair: { waffle: hair!.waffle.toReversed(), native: hair!.native.toReversed() },
    }
    const [probe, hairBatch, integratorBatch] = matrix.telemetry.matrix!
    matrix.telemetry = {
      "scene-hair": [probe!, hairBatch!],
      "scene-integrator": [integratorBatch!],
    }
    expect(emitMatrix(matrix).verdict).toBe(HARDWARE_VERDICT.PASS)
  })

  test("refuses a stale score for a frame that its batch did not write", () => {
    const passing = passingMatrix(PC_NVIDIA_VULKAN)
    passing.telemetry.matrix![1]!.outputFiles = ["/run/opengl/tmp_curls0001.png"]
    expectRefused(passing, /"hair\/strands" has a scored frame that its invocation did not write/)

    const limited = limitedMatrix(directory, M1_METAL)
    limited.telemetry.matrix![1]!.outputFiles = ["/run/opengl/tmp_strands0001.png"]
    expectRefused(limited, /"hair\/curls" has a scored frame that its invocation did not write/)

    // Another batch writing the same file name does not vouch for this one.
    const elsewhere = passingMatrix(PC_NVIDIA_VULKAN)
    const [, hair, integrator] = elsewhere.telemetry.matrix!
    integrator!.outputFiles = (integrator!.outputFiles as string[]).concat(
      (hair!.outputFiles as string[]).splice(1),
    )
    expectRefused(elsewhere, /"hair\/strands" has a scored frame that its invocation did not write/)
  })

  test("refuses any invocation that did not end cleanly, even beside passing scenes", () => {
    const problems: readonly [Readonly<Record<string, unknown>>, string][] = [
      [{ exitCode: 124, timedOut: true }, "non-zero exit,timeout"],
      [{ exitCode: 1 }, "non-zero exit"],
      [{ crashed: true }, "crash"],
      [{ webgpuErrors: 1 }, "WebGPU errors"],
      [{ bindFailed: 1 }, "failed bindings"],
      [{ drawDeclined: 1 }, "declined draws"],
      [{ pageErrorCount: 1 }, "page errors"],
    ]
    const subjects = ["\\(probe\\)", "\\(hair: curls.blend,strands.blend\\)"]
    for (const [index, subject] of subjects.entries()) {
      for (const [change, problem] of problems) {
        const matrix = passingMatrix(PC_NVIDIA_VULKAN)
        Object.assign(matrix.telemetry.matrix![index]!, change)
        expectRefused(matrix, new RegExp(`${subject} did not end cleanly: ${problem}$`))
      }
    }
  })
})

describe("telemetry changed after the run", () => {
  const input = blenderReceiptInput(PC_NVIDIA_VULKAN, SOURCE_COMMIT)
  const rewrite = (change: (text: string) => string, repin: boolean): string => {
    const path = writeMatrix(directory, passingMatrix(PC_NVIDIA_VULKAN))
    const telemetryPath = join(directory, "matrix", "telemetry.jsonl")
    const text = change(readFileSync(telemetryPath, "utf8"))
    writeFileSync(telemetryPath, text)
    if (!repin) return path
    const document = JSON.parse(readFileSync(path, "utf8"))
    document.telemetry[0].sha256 = digest(text)
    writeFileSync(path, JSON.stringify(document))
    return path
  }
  const dropProbe = (text: string) => text.slice(text.indexOf("\n") + 1)

  test("refuses a telemetry file that no longer has its pinned digest", () => {
    expect(() => emitWritten(rewrite(dropProbe, false), input)).toThrow(
      /matrix\/telemetry\.jsonl has a different digest/,
    )
  })

  test("refuses a lost probe even when the shortened file is pinned", () => {
    expect(() => emitWritten(rewrite(dropProbe, true), input)).toThrow(
      /telemetry\.jsonl has 2 invocations but the harness counted 3/,
    )
  })

  test("refuses a missing harness summary", () => {
    const path = writeMatrix(directory, passingMatrix(PC_NVIDIA_VULKAN))
    rmSync(join(directory, "matrix", "summary.json"))
    expect(() => emitWritten(path, input)).toThrow(/ENOENT/)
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
