import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { HARDWARE_VERDICT } from "./hardware-qualification-receipt.ts"
import { HARDWARE_PROFILE } from "./qualification-policy.ts"
import {
  blenderReceiptInput,
  categoryOf,
  digest,
  dropOutput,
  emitMatrix,
  emitWritten,
  EXCLUDED_SCENE,
  failNative,
  failReference,
  harnessOutput,
  LIMITED_SCENE,
  limitedMatrix,
  passingMatrix,
  resultOf,
  writeMatrix,
  type FixtureMatrix,
  type FixtureOutput,
} from "./scene-matrix-fixture.ts"

const { M1_METAL, PC_NVIDIA_VULKAN } = HARDWARE_PROFILE
const OTHER_DIGEST = digest("something else")
const PASSING_SCENE = "hair/strands"
const PROBE = 0
const HAIR_BATCH = 1

let directory: string
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "scene-harness-"))
})
afterAll(() => rmSync(directory, { recursive: true, force: true }))

function expectRefused(matrix: FixtureMatrix, message: RegExp): void {
  expect(() => emitMatrix(directory, matrix)).toThrow(message)
}

/** One output directory per category, as the M1 runs were recorded. */
function splitMatrix(matrix: FixtureMatrix): readonly [FixtureOutput, FixtureOutput] {
  const { summary, telemetry } = matrix.harness.matrix!
  const hair = harnessOutput(M1_METAL, telemetry.slice(0, 2), summary.categories.slice(0, 1))
  const integrator = harnessOutput(M1_METAL, telemetry.slice(2), summary.categories.slice(1))
  matrix.harness = { "scene-hair": hair, "scene-integrator": integrator }
  return [hair, integrator]
}

interface TamperCase {
  readonly name: string
  readonly message: RegExp
  readonly change: (output: FixtureOutput, matrix: FixtureMatrix) => void
}

function testRefusals(cases: readonly TamperCase[]): void {
  for (const { name, message, change } of cases) {
    test(`refuses ${name}`, () => {
      const matrix = passingMatrix(M1_METAL)
      change(matrix.harness.matrix!, matrix)
      expectRefused(matrix, message)
    })
  }
}

describe("a summary from another build or adapter", () => {
  testRefusals([
    {
      name: "a summary that ran another guest",
      message: /summary\.json ran guest [0-9a-f]{64} but the receipt says [0-9a-f]{64}$/,
      change: ({ summary }) => (summary.blenderSha256 = OTHER_DIGEST),
    },
    {
      name: "a summary from another vendor's adapter",
      message: /summary\.json\.adapter is nvidia\/metal-3 but the receipt says apple\/metal-3$/,
      change: ({ summary: { adapter } }) => {
        adapter.page.vendor = "nvidia"
        adapter.worker.vendor = "nvidia"
      },
    },
    {
      name: "a summary from another architecture",
      message: /summary\.json\.adapter is apple\/metal-4 but the receipt says apple\/metal-3$/,
      change: ({ summary: { adapter } }) => {
        adapter.page.architecture = "metal-4"
        adapter.worker.architecture = "metal-4"
      },
    },
    {
      name: "a worker that used another adapter than the page",
      message: /summary\.json\.adapter differs between page and worker$/,
      change: ({ summary }) => (summary.adapter.worker.architecture = "metal-4"),
    },
    {
      name: "a software adapter",
      message: /summary\.json\.adapter is a fallback adapter$/,
      change: ({ summary: { adapter } }) => {
        adapter.page.isFallbackAdapter = true
        adapter.worker.isFallbackAdapter = true
      },
    },
  ])

  test("checks every summary of a split run, also beside a valid skip", () => {
    const changes: readonly [RegExp, (output: FixtureOutput) => void][] = [
      [
        /scene-integrator\/summary\.json ran guest/,
        (o) => (o.summary.blenderSha256 = OTHER_DIGEST),
      ],
      [
        /scene-integrator\/summary\.json\.adapter is nvidia\/ampere/,
        (o) => (o.summary.adapter = harnessOutput(PC_NVIDIA_VULKAN, [], []).summary.adapter),
      ],
    ]
    for (const [message, change] of changes) {
      const matrix = limitedMatrix(directory, M1_METAL)
      const [, integrator] = splitMatrix(matrix)
      expect(emitMatrix(directory, matrix).verdict).toBe(HARDWARE_VERDICT.KNOWN_LIMITATION)
      change(integrator)
      expectRefused(matrix, message)
    }
  })
})

describe("outcomes that the harness recorded", () => {
  test("a passing result cannot replace a recorded failure", () => {
    const native = passingMatrix(PC_NVIDIA_VULKAN)
    failNative(native, PASSING_SCENE, 162)
    const { verdict, failures } = emitMatrix(directory, native)
    expect(verdict).toBe(HARDWARE_VERDICT.FAIL)
    expect(failures).toEqual(["hair/strands: differs"])
    resultOf(native, PASSING_SCENE).native!.failingPixels = 0
    expectRefused(native, /0 native failing pixels but the harness recorded 162/)

    const reference = passingMatrix(M1_METAL)
    failReference(reference, PASSING_SCENE, 5)
    resultOf(reference, PASSING_SCENE).reference.failingPixels = 0
    expectRefused(reference, /reference failed with no failing pixels/)
  })

  testRefusals([
    {
      name: "a summary that lost a scene which ran",
      message: /summary\.json has no outcome for scenes that ran: hair\/strands$/,
      change: (_, matrix) => {
        const { vsReference, vsNative526 } = categoryOf(matrix)
        vsReference.passedTests.pop()
        vsReference.passed -= 1
        vsNative526.compared -= 1
        vsNative526.passed -= 1
      },
    },
    {
      name: "a summary naming a scene that never ran",
      message: /records "hair\/ghost", which matrix\/telemetry\.jsonl never ran$/,
      change: (_, matrix) => {
        const { vsReference, vsNative526 } = categoryOf(matrix)
        vsReference.passedTests.push("ghost")
        vsReference.passed += 1
        vsNative526.missingNative += 1
      },
    },
    {
      name: "a scene with two outcomes",
      message: /vsReference contains duplicate scene "strands"$/,
      change: (_, matrix) => {
        failReference(matrix, PASSING_SCENE, 5)
        const { vsReference } = categoryOf(matrix)
        vsReference.passedTests.push("strands")
        vsReference.passed += 1
      },
    },
    {
      name: "an outcome list that does not match its count",
      message: /vsReference\.passed is 2 but it lists 1 tests$/,
      change: (_, matrix) => categoryOf(matrix).vsReference.passedTests.pop(),
    },
    {
      name: "a failure with no recorded cause",
      message: /vsReference\.failedTests disagrees with its lists of failure causes$/,
      change: (_, matrix) => {
        const { vsReference } = categoryOf(matrix)
        vsReference.failedTests.push("strands")
        vsReference.failed += 1
      },
    },
    {
      name: "a native failure whose pixels were not recorded",
      message: /overThreshold has no pixel count: "many pixels"$/,
      change: (_, matrix) => {
        failNative(matrix, PASSING_SCENE, 5)
        categoryOf(matrix).vsNative526.failedTests[0]!.overThreshold = "many pixels"
      },
    },
    {
      name: "a native failure listed twice",
      message: /vsNative526 contains duplicate scene "strands"$/,
      change: (_, matrix) => {
        failNative(matrix, PASSING_SCENE, 5)
        failNative(matrix, PASSING_SCENE, 5)
      },
    },
    {
      name: "a native failure for a scene that the plan excludes",
      message: /failedTests names scenes it cannot have compared: volume_ray$/,
      change: (_, matrix) => {
        resultOf(matrix, EXCLUDED_SCENE).native = resultOf(matrix, PASSING_SCENE).native
        failNative(matrix, EXCLUDED_SCENE, 5)
      },
    },
  ])

  test("refuses native counts that do not cover every eligible frame", () => {
    for (const field of ["compared", "passed", "failed", "missingNative"] as const) {
      const matrix = passingMatrix(M1_METAL)
      categoryOf(matrix).vsNative526[field] += 1
      expectRefused(matrix, new RegExp(`vsNative526\\.${field} is \\d, expected \\d$`))
    }
  })

  test("refuses an exit code that the test results do not explain", () => {
    for (const exitCode of [1, 2, -9]) {
      const matrix = passingMatrix(M1_METAL)
      categoryOf(matrix).exitCode = exitCode
      expectRefused(
        matrix,
        new RegExp(`exitCode is ${exitCode}, but its test results account for 0`),
      )
    }
    const failing = passingMatrix(M1_METAL)
    failReference(failing, PASSING_SCENE, 5)
    expect(categoryOf(failing).exitCode).toBe(1)
    expect(emitMatrix(directory, failing).suite.failed).toBe(1)
    categoryOf(failing).exitCode = 0
    expectRefused(failing, /exitCode is 0, but its test results account for 1/)
  })

  test("refuses a passing outcome for a frame that its batch did not write", () => {
    const disagrees = (scene: string) =>
      new RegExp(`records "${scene}" as passed, which disagrees with the frames in`)
    const passing = passingMatrix(PC_NVIDIA_VULKAN)
    dropOutput(passing, "strands")
    expectRefused(passing, disagrees(PASSING_SCENE))

    const limited = limitedMatrix(directory, M1_METAL)
    dropOutput(limited, "curls")
    expectRefused(limited, disagrees(LIMITED_SCENE))

    // Another batch writing the same file name does not vouch for this one.
    const elsewhere = passingMatrix(PC_NVIDIA_VULKAN)
    dropOutput(elsewhere, "strands")
    const integrator = elsewhere.harness.matrix!.telemetry[2]!
    integrator.outputFiles = (integrator.outputFiles as string[]).concat("/x/tmp_strands0001.png")
    expectRefused(elsewhere, disagrees(PASSING_SCENE))
  })

  test("refuses a frame that the harness says was never written", () => {
    for (const outcome of ["crashed", "noOutput"] as const) {
      const matrix = passingMatrix(M1_METAL)
      failReference(matrix, PASSING_SCENE, 5)
      const { vsReference, vsNative526 } = categoryOf(matrix)
      Object.assign(vsReference, { verifyFailed: 0, verifyFailedTests: [] })
      Object.assign(vsReference, { [outcome]: 1, [`${outcome}Tests`]: ["strands"] })
      Object.assign(vsNative526, { compared: 1, passed: 1 })
      expectRefused(matrix, new RegExp(`as ${outcome}, which disagrees with the frames in`))
    }
  })
})

describe("runs that did not end cleanly", () => {
  test("refuses any unclean invocation, even beside passing scenes", () => {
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
        Object.assign(matrix.harness.matrix!.telemetry[index]!, change)
        expectRefused(matrix, new RegExp(`${subject} did not end cleanly: ${problem}$`))
      }
    }
  })

  test("refuses a nonzero total in the summary beside clean telemetry", () => {
    const totals = [
      "webgpuErrors",
      "bindFailed",
      "drawDeclined",
      "pageErrors",
      "timedOut",
      "crashed",
    ]
    for (const total of totals) {
      const matrix = passingMatrix(PC_NVIDIA_VULKAN)
      categoryOf(matrix, "integrator").telemetry[total] = 1
      expectRefused(
        matrix,
        new RegExp(`categories\\[1\\]\\.telemetry did not end cleanly: ${total}$`),
      )
    }
  })

  testRefusals([
    {
      name: "a lost probe line",
      message: /telemetry\.jsonl has 2 invocations but the harness counted 3$/,
      change: ({ telemetry }) => telemetry.shift(),
    },
    {
      name: "a scene that two invocations ran",
      message: /telemetry\.jsonl contains duplicate scene "hair\/curls"$/,
      change: ({ telemetry }) => {
        telemetry[PROBE] = telemetry[HAIR_BATCH]!
      },
    },
    {
      name: "an invocation that lost a counter",
      message: /telemetry\.jsonl:1\.drawDeclined must be a non-negative safe integer$/,
      change: ({ telemetry }) => delete telemetry[PROBE]!.drawDeclined,
    },
    {
      name: "an invocation with no timeout flag",
      message: /telemetry\.jsonl:1\.timedOut must be a boolean$/,
      change: ({ telemetry }) => delete telemetry[PROBE]!.timedOut,
    },
    {
      name: "an invocation with no exit code",
      message: /telemetry\.jsonl:1\.exitCode must be an integer$/,
      change: ({ telemetry }) => (telemetry[PROBE]!.exitCode = null),
    },
    {
      name: "an invocation naming something other than a scene file",
      message: /names "strands", which is not a \.blend file$/,
      change: ({ telemetry }) => (telemetry[HAIR_BATCH]!.blends = ["curls.blend", "strands"]),
    },
  ])
})

describe("harness files that do not belong together", () => {
  test("refuses a summary beside another category's telemetry", () => {
    const matrix = passingMatrix(M1_METAL)
    const [hair, integrator] = splitMatrix(matrix)
    // Equal invocation counts, so only the scenes can tell the two apart.
    hair.telemetry.shift()
    categoryOf(matrix).telemetry.invocations = 1
    const { summary } = hair
    hair.summary = integrator.summary
    integrator.summary = summary
    expectRefused(matrix, /scene-hair\/summary\.json records "integrator\/backface", which/)
  })

  test("refuses one summary supplied for two directories", () => {
    const matrix = passingMatrix(M1_METAL)
    const [hair, integrator] = splitMatrix(matrix)
    hair.telemetry.shift()
    categoryOf(matrix).telemetry.invocations = 1
    integrator.summary = hair.summary
    expectRefused(matrix, /scene-integrator\/summary\.json records "hair\/curls", which/)
  })

  const input = blenderReceiptInput(M1_METAL, "1".repeat(40))

  test("refuses either file once it no longer has its pinned digest", () => {
    for (const file of ["telemetry.jsonl", "summary.json"]) {
      const path = writeMatrix(directory, passingMatrix(M1_METAL))
      const changed = join(directory, "matrix", file)
      writeFileSync(changed, `${readFileSync(changed, "utf8")}\n`)
      expect(() => emitWritten(path, input)).toThrow(
        new RegExp(`matrix/${file} has a different digest`),
      )
    }
  })

  test("refuses a missing file and a directory outside the document's own", () => {
    for (const file of ["telemetry.jsonl", "summary.json"]) {
      const path = writeMatrix(directory, passingMatrix(M1_METAL))
      rmSync(join(directory, "matrix", file))
      expect(() => emitWritten(path, input)).toThrow(/ENOENT/)
    }
    const path = writeMatrix(directory, passingMatrix(M1_METAL))
    const document = JSON.parse(readFileSync(path, "utf8"))
    document.harness[0].directory = "../matrix"
    writeFileSync(path, JSON.stringify(document))
    expect(() => emitWritten(path, input)).toThrow(/directory must be a plain relative path/)
  })
})
