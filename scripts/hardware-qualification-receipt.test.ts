import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, expect, test } from "bun:test"
import { FAMILY } from "../tools/release-schema.ts"
import {
  emitHardwareReceipt,
  HARDWARE_RECEIPT_ROOT,
  HARDWARE_RECEIPT_SCHEMA,
  HARDWARE_VERDICT,
  reportKnownLimitationSkips,
  verifyHardwareQualification,
  type HardwareReceiptFile,
  type VerifyHardwareQualificationOptions,
} from "./hardware-qualification-receipt.ts"
import { verifyCommittedHardwareReceipts } from "./program-release.ts"
import {
  BLENDER_HARDWARE_GL_CHECKS,
  BLENDER_HARDWARE_SUITES,
  HARDWARE_PROFILE,
  NO_HARDWARE_REQUIREMENT,
  QUALIFICATION_POLICY_BY_FAMILY,
  type HardwareProfile,
  type HardwareRequirement,
  type KnownLimitation,
} from "./qualification-policy.ts"
import {
  blenderReceiptInput,
  FIXTURE_POLICY,
  LIMITED_SCENE,
  limitedMatrix,
  passingMatrix,
  writeMatrix,
  type FixtureMatrix,
} from "./scene-matrix-fixture.ts"

const RELEASED_SHA = "a".repeat(64)
const OTHER_SHA = "b".repeat(64)
const ANCESTOR_COMMIT = "1".repeat(40)
const UNRELATED_COMMIT = "2".repeat(40)
const PROGRAM_ID = "awk"
const REQUIRED_GL_CHECK = "framebufferComplete"
const REQUIRED_SUITE = "conformance"

function suite(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  const merged = { name: REQUIRED_SUITE, passed: 10, failed: 0, skipped: [], ...overrides }
  return { planned: merged.passed + merged.failed + merged.skipped.length, ...merged }
}

function receiptFile(
  profile: HardwareProfile,
  overrides: Readonly<Record<string, unknown>> = {},
): HardwareReceiptFile {
  const receipt = {
    schema: HARDWARE_RECEIPT_SCHEMA,
    family: FAMILY.AWK,
    profile,
    sourceCommit: ANCESTOR_COMMIT,
    program: PROGRAM_ID,
    wasmSha256: RELEASED_SHA,
    browser: { name: "chromium", version: "140.0.0" },
    adapter: {
      vendor: "nvidia",
      architecture: "ada",
      description: "discrete",
      limits: { maxTextureDimension2D: 16384 },
    },
    gl: { version: "3.3", profile: "core", checks: { framebufferComplete: true } },
    errors: { webgpu: 0, bindFailed: 0 },
    suites: [suite({ passed: 12 })],
    benchmarks: { frameMs: 7.5 },
    sceneInventorySha256: null,
    verdict: HARDWARE_VERDICT.PASS,
    ...overrides,
  }
  return {
    path: `${HARDWARE_RECEIPT_ROOT}/${FAMILY.AWK}/${profile}.json`,
    text: `${JSON.stringify(receipt, null, 2)}\n`,
  }
}

function requirement(
  profiles: readonly HardwareProfile[],
  overrides: Partial<HardwareRequirement> = {},
): HardwareRequirement {
  return { profiles, glChecks: [REQUIRED_GL_CHECK], suites: [REQUIRED_SUITE], ...overrides }
}

function verify(
  receipts: readonly HardwareReceiptFile[],
  requiredProfiles: readonly HardwareProfile[] = [HARDWARE_PROFILE.PC_NVIDIA_VULKAN],
  overrides: Partial<HardwareRequirement> = {},
): ReturnType<typeof verifyHardwareQualification> {
  const options: VerifyHardwareQualificationOptions = {
    family: FAMILY.AWK,
    requirement: requirement(requiredProfiles, overrides),
    releasedWasmSha256: new Map([[PROGRAM_ID, RELEASED_SHA]]),
    receipts,
    isReleaseAncestor: (commit) => commit === ANCESTOR_COMMIT,
  }
  return verifyHardwareQualification(options)
}

describe("hardware qualification receipts", () => {
  test("binds a passing receipt for each required profile to the released artifact", () => {
    const bound = verify(
      [receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN), receiptFile(HARDWARE_PROFILE.M1_METAL)],
      [HARDWARE_PROFILE.PC_NVIDIA_VULKAN, HARDWARE_PROFILE.M1_METAL],
    )
    expect(bound.map((receipt) => receipt.profile)).toEqual([
      HARDWARE_PROFILE.PC_NVIDIA_VULKAN,
      HARDWARE_PROFILE.M1_METAL,
    ])
  })

  test("requires nothing from families without hardware profiles", () => {
    expect(verify([], [], NO_HARDWARE_REQUIREMENT)).toEqual([])
  })

  test("rejects a missing required profile", () => {
    expect(() =>
      verify(
        [receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN)],
        [HARDWARE_PROFILE.PC_NVIDIA_VULKAN, HARDWARE_PROFILE.M1_METAL],
      ),
    ).toThrow(/awk: missing hardware receipt for required profile "m1-metal"/)
  })

  test("rejects a receipt for a different wasm sha256", () => {
    expect(() =>
      verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { wasmSha256: OTHER_SHA })]),
    ).toThrow(/no "pc-nvidia-vulkan" hardware receipt matches the released wasm sha256/)
  })

  test("rejects a receipt for a program the release does not ship", () => {
    expect(() =>
      verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { program: "gawk" })]),
    ).toThrow(/matches the released wasm sha256/)
  })

  test("rejects a source commit that is not an ancestor of the release commit", () => {
    expect(() =>
      verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { sourceCommit: UNRELATED_COMMIT })]),
    ).toThrow(/sourceCommit 2{40} is not an ancestor of the release commit/)
  })

  test("rejects a failing verdict", () => {
    const failing = { verdict: HARDWARE_VERDICT.FAIL, suites: [suite({ failed: 1 })] }
    expect(() => verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, failing)])).toThrow(
      /verdict is "fail"$/,
    )
  })

  test("rejects a pass verdict that contradicts the recorded evidence", () => {
    const cases: readonly [Readonly<Record<string, unknown>>, RegExp][] = [
      [
        { gl: { version: "3.3", profile: "core", checks: { framebufferComplete: false } } },
        /passes with failing GL checks: framebufferComplete/,
      ],
      [{ errors: { webgpu: 1, bindFailed: 0 } }, /passes with WebGPU errors/],
      [{ errors: { webgpu: 0, bindFailed: 2 } }, /passes with bind=failed contexts/],
      [
        { suites: [suite({ passed: 11, failed: 1 })] },
        /verdict is "pass" but its suites amount to "fail"/,
      ],
      [{ verdict: HARDWARE_VERDICT.FAIL }, /verdict is "fail" but its suites amount to "pass"/],
      [
        { suites: [suite({ planned: 11 })] },
        /planned disagrees with its passed, failed and skipped/,
      ],
    ]
    for (const [overrides, message] of cases) {
      expect(() => verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, overrides)])).toThrow(
        message,
      )
    }
  })

  test("rejects a pass verdict with empty or incomplete evidence", () => {
    const gl = (checks: Readonly<Record<string, boolean>>) => ({
      gl: { version: "3.3", profile: "core", checks },
    })
    const cases: readonly [Readonly<Record<string, unknown>>, RegExp][] = [
      [gl({}), /passes with no GL checks/],
      [gl({ depthTexture: true }), /missing required GL checks: framebufferComplete/],
      [{ suites: [suite({ passed: 0 })] }, /passes with suites that ran no tests: conformance/],
      [{ suites: [suite({ name: "smoke" })] }, /missing required suites: conformance/],
    ]
    for (const [overrides, message] of cases) {
      expect(() => verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, overrides)])).toThrow(
        message,
      )
    }
  })

  test("rejects a hardware requirement that names no evidence to check", () => {
    const receipts = [receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN)]
    expect(() => verify(receipts, [HARDWARE_PROFILE.PC_NVIDIA_VULKAN], { glChecks: [] })).toThrow(
      /names profiles but no required GL checks/,
    )
    expect(() => verify(receipts, [HARDWARE_PROFILE.PC_NVIDIA_VULKAN], { suites: [] })).toThrow(
      /names profiles but no required suites/,
    )
  })

  test("only parses stale receipts for earlier artifacts of the same profile", () => {
    const bound = verify([
      receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, {
        wasmSha256: OTHER_SHA,
        sourceCommit: UNRELATED_COMMIT,
        suites: [suite({ failed: 1 })],
        verdict: HARDWARE_VERDICT.FAIL,
      }),
      receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN),
    ])
    expect(bound).toHaveLength(1)
    expect(bound[0]!.wasmSha256).toBe(RELEASED_SHA)
  })

  test("rejects receipts filed under another family, unknown profiles and unknown keys", () => {
    expect(() =>
      verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { family: FAMILY.TAR })]),
    ).toThrow(/belongs to family tar/)
    expect(() => verify([receiptFile("intel-arc" as HardwareProfile)])).toThrow(
      /profile is unknown: "intel-arc"/,
    )
    expect(() =>
      verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { notes: "looked fine" })]),
    ).toThrow(/notes/)
  })

  test("rejects a suite listed twice", () => {
    const suites = [suite(), suite()]
    expect(() => verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { suites })])).toThrow(
      /duplicate suite "conformance"/,
    )
  })

  test("rejects receipts of the previous schema", () => {
    const schema = "waffle-hardware-qualification/1"
    expect(() => verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { schema })])).toThrow(
      /schema mismatch/,
    )
  })
})

const M1_ADAPTER = { vendor: "apple", architecture: "metal-3", description: "Apple M1", limits: {} }
const LIMITATION: KnownLimitation = {
  id: "equal-depth",
  reason: "Depth moves by one step.",
  profile: HARDWARE_PROFILE.M1_METAL,
  suite: REQUIRED_SUITE,
  adapter: { vendor: M1_ADAPTER.vendor, architecture: M1_ADAPTER.architecture },
}

function side(pixels: number, overrides: Readonly<Record<string, unknown>> = {}) {
  const image = "d".repeat(64)
  return {
    image,
    passed: pixels === 0,
    failingPixels: pixels,
    attributedPixels: pixels,
    ...overrides,
  }
}

function skip(test: string, overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    test,
    limitation: LIMITATION.id,
    image: "c".repeat(64),
    native: side(72),
    reference: side(0),
    evidence: { file: "captures/scene.tar", sha256: "e".repeat(64) },
    ...overrides,
  }
}

function limitedReceipt(
  skipped: readonly unknown[],
  profile: HardwareProfile = HARDWARE_PROFILE.M1_METAL,
  overrides: Readonly<Record<string, unknown>> = {},
): HardwareReceiptFile {
  return receiptFile(profile, {
    adapter: M1_ADAPTER,
    suites: [suite({ skipped })],
    verdict: HARDWARE_VERDICT.KNOWN_LIMITATION,
    ...overrides,
  })
}

describe("the scene plan a receipt was scored on", () => {
  const plan = "d".repeat(64)
  const otherPlan = "e".repeat(64)
  const { M1_METAL, PC_NVIDIA_VULKAN } = HARDWARE_PROFILE
  const sceneInventorySha256 = { [PC_NVIDIA_VULKAN]: plan, [M1_METAL]: otherPlan }
  const check = (scored: string | null, policy: Partial<HardwareRequirement>) =>
    verify([receiptFile(PC_NVIDIA_VULKAN, { sceneInventorySha256: scored })], undefined, policy)

  test("accepts the policy's digest for the receipt's own profile", () => {
    expect(check(plan, { sceneInventorySha256 })[0]!.sceneInventorySha256).toBe(plan)
  })

  test("rejects another profile's plan, a missing plan and a plan the policy does not have", () => {
    const mismatch = /was not scored on the full scene plan in the hardware policy/
    expect(() => check(otherPlan, { sceneInventorySha256 })).toThrow(mismatch)
    expect(() => check(null, { sceneInventorySha256 })).toThrow(mismatch)
    expect(() => check(plan, {})).toThrow(mismatch)
    expect(() => check("full", { sceneInventorySha256 })).toThrow(/sceneInventorySha256/)
  })
})

describe("skips for a known limitation", () => {
  const profiles = [HARDWARE_PROFILE.M1_METAL]
  const verifyLimited = (
    receipt: HardwareReceiptFile,
    knownLimitation: KnownLimitation | undefined = LIMITATION,
  ) => verify([receipt], profiles, { knownLimitation })

  test("accepts covered skips and names them without counting them as passed", () => {
    const bound = verifyLimited(limitedReceipt([skip("hair/a"), skip("hair/b")]))
    expect(bound[0]!.verdict).toBe(HARDWARE_VERDICT.KNOWN_LIMITATION)
    expect(bound[0]!.suites[0]).toMatchObject({ planned: 12, passed: 10, failed: 0 })
    expect(reportKnownLimitationSkips(bound, LIMITATION)).toEqual([
      {
        family: FAMILY.AWK,
        profile: HARDWARE_PROFILE.M1_METAL,
        suite: REQUIRED_SUITE,
        limitation: LIMITATION.id,
        reason: LIMITATION.reason,
        skippedCount: 2,
        skippedTests: ["hair/a", "hair/b"],
      },
    ])
  })

  test("rejects every skip once the policy entry is deleted", () => {
    expect(() => verify([limitedReceipt([skip("hair/a")])], profiles)).toThrow(
      /skips tests in "conformance" that no known limitation covers: hair\/a/,
    )
  })

  test("rejects a skip on another profile, suite, adapter or limitation", () => {
    const uncovered = /no known limitation covers: hair\/a/
    const rows = [skip("hair/a")]
    const policies: readonly Partial<KnownLimitation>[] = [
      { profile: HARDWARE_PROFILE.PC_NVIDIA_VULKAN },
      { suite: "smoke" },
      { adapter: { vendor: "nvidia", architecture: M1_ADAPTER.architecture } },
      { adapter: { vendor: M1_ADAPTER.vendor, architecture: "metal-4" } },
      { id: "sampler-stripe" },
    ]
    for (const override of policies) {
      expect(() => verifyLimited(limitedReceipt(rows), { ...LIMITATION, ...override })).toThrow(
        uncovered,
      )
    }
    expect(() =>
      verify([limitedReceipt(rows, HARDWARE_PROFILE.PC_NVIDIA_VULKAN)], undefined, {
        knownLimitation: LIMITATION,
      }),
    ).toThrow(uncovered)
  })

  test("rejects an RTX failure beside a valid M1 skip", () => {
    const rtx = receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, {
      suites: [suite({ failed: 1 })],
      verdict: HARDWARE_VERDICT.FAIL,
    })
    expect(() =>
      verify(
        [limitedReceipt([skip("hair/a")]), rtx],
        [HARDWARE_PROFILE.M1_METAL, HARDWARE_PROFILE.PC_NVIDIA_VULKAN],
        { knownLimitation: LIMITATION },
      ),
    ).toThrow(/pc-nvidia-vulkan\.json verdict is "fail"/)
  })

  test("still requires passing tests, GL checks and zero errors beside a skip", () => {
    const rows = [skip("hair/a")]
    const cases: readonly [Readonly<Record<string, unknown>>, RegExp][] = [
      [{ suites: [suite({ passed: 0, skipped: rows })] }, /suites that ran no tests/],
      [{ errors: { webgpu: 1, bindFailed: 0 } }, /WebGPU errors/],
      [
        { gl: { version: "4.6", profile: "core", checks: { [REQUIRED_GL_CHECK]: false } } },
        /failing GL checks/,
      ],
    ]
    for (const [overrides, message] of cases) {
      expect(() => verifyLimited(limitedReceipt(rows, undefined, overrides))).toThrow(message)
    }
  })

  test("rejects rows and verdicts that contradict each other", () => {
    const row = skip("hair/a")
    const cases: readonly [HardwareReceiptFile, RegExp][] = [
      [limitedReceipt([row, row]), /duplicate scene "hair\/a"/],
      [limitedReceipt([skip("hair/a", { native: side(0) })]), /failed no comparison/],
      [
        limitedReceipt([skip("hair/a", { native: side(2, { passed: true }) })]),
        /failed no comparison/,
      ],
      [
        limitedReceipt([skip("hair/a", { native: side(72, { attributedPixels: 71 }) })]),
        /failing pixels that are not attributed/,
      ],
      [
        limitedReceipt([skip("hair/a", { reference: side(9, { attributedPixels: 8 }) })]),
        /failing pixels that are not attributed/,
      ],
      [
        limitedReceipt([row], undefined, { verdict: HARDWARE_VERDICT.PASS }),
        /verdict is "pass" but its suites amount to "known-limitation"/,
      ],
      [
        limitedReceipt([row], undefined, { suites: [suite({ planned: 10, skipped: [row] })] }),
        /planned disagrees/,
      ],
    ]
    for (const [receipt, message] of cases) {
      expect(() => verifyLimited(receipt)).toThrow(message)
    }
  })

  test("grants exactly one skip in the whole release policy", () => {
    const granted = Object.entries(QUALIFICATION_POLICY_BY_FAMILY).filter(
      ([, policy]) => policy.hardware.knownLimitation,
    )
    expect(granted.map(([family]) => family)).toEqual([FAMILY.BLENDER])
    expect(granted[0]![1].hardware.knownLimitation).toMatchObject({
      id: "m1-metal-equal-depth",
      profile: HARDWARE_PROFILE.M1_METAL,
      suite: "eevee-render",
      adapter: { vendor: "apple", architecture: "metal-3" },
    })
  })
})

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
}

function commitFile(repo: string, path: string, text: string, message: string): string {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), text)
  git(repo, ["add", path])
  git(repo, ["commit", "-q", "-m", message])
  return git(repo, ["rev-parse", "HEAD"])
}

function trackedBlobsAt(repo: string, commit: string): ReadonlyMap<string, string> {
  const lines = git(repo, ["ls-tree", "-r", commit]).split("\n")
  return new Map(
    lines.map((line) => {
      const [meta, path] = line.split("\t") as [string, string]
      return [path, meta.split(" ")[2]!]
    }),
  )
}

describe("committed hardware receipts at release assembly", () => {
  test("reads receipts from the release commit tree and checks sourceCommit ancestry", () => {
    const repo = mkdtempSync(join(tmpdir(), "hardware-receipt-git-"))
    try {
      git(repo, ["init", "-q", "-b", "main"])
      git(repo, ["config", "user.email", "test@waffleos.dev"])
      git(repo, ["config", "user.name", "Hardware Receipt Test"])
      const builtAt = commitFile(repo, "packages/awk/recipe.txt", "awk\n", "build awk")
      git(repo, ["checkout", "-q", "-b", "side"])
      const sideCommit = commitFile(repo, "notes.txt", "side\n", "unrelated side branch")
      git(repo, ["checkout", "-q", "main"])
      const receiptPath = `${HARDWARE_RECEIPT_ROOT}/${FAMILY.AWK}/pc-nvidia-vulkan.json`
      const receiptText = (sourceCommit: string): string =>
        receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { sourceCommit }).text
      const releaseCommit = commitFile(repo, receiptPath, receiptText(builtAt), "record receipt")
      const sideReceiptRelease = commitFile(
        repo,
        receiptPath,
        receiptText(sideCommit),
        "record receipt from a side branch",
      )
      const check = (commit: string) =>
        verifyCommittedHardwareReceipts({
          repoRoot: repo,
          releaseCommit: commit,
          trackedBlobs: trackedBlobsAt(repo, commit),
          family: FAMILY.AWK,
          releasedWasmSha256: new Map([[PROGRAM_ID, RELEASED_SHA]]),
          requirement: requirement([HARDWARE_PROFILE.PC_NVIDIA_VULKAN]),
        })

      // The receipt commit itself descends from the build commit; equality is not required.
      expect(() => check(releaseCommit)).not.toThrow()
      expect(() => check(sideReceiptRelease)).toThrow(/is not an ancestor of the release commit/)
      expect(() => check(builtAt)).toThrow(/missing hardware receipt for required profile/)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  test("rejects duplicate profiles and supports the emit/validate CLI for blender", () => {
    const blenderChecks = BLENDER_HARDWARE_GL_CHECKS
    const blenderSuites = BLENDER_HARDWARE_SUITES
    const { wasmSha256 } = blenderReceiptInput(HARDWARE_PROFILE.M1_METAL, ANCESTOR_COMMIT)
    const { PC_NVIDIA_VULKAN } = HARDWARE_PROFILE
    const repeated = [PC_NVIDIA_VULKAN, PC_NVIDIA_VULKAN]
    expect(() => verify([], repeated)).toThrow(/duplicate entry "pc-nvidia-vulkan"/)

    // Exercise the real emit + validate CLI end-to-end against a temporary Git repo.
    const cliPath = resolve(import.meta.dirname, "hardware-qualification-receipt.ts")
    const repo = mkdtempSync(join(tmpdir(), "hardware-receipt-cli-"))
    try {
      git(repo, ["init", "-q", "-b", "main"])
      git(repo, ["config", "user.email", "test@waffleos.dev"])
      git(repo, ["config", "user.name", "Hardware Receipt CLI Test"])
      const buildCommit = commitFile(repo, "packages/blender/recipe.txt", "blender\n", "build")
      const emittedPcPath = join(
        repo,
        HARDWARE_RECEIPT_ROOT,
        FAMILY.BLENDER,
        `${HARDWARE_PROFILE.PC_NVIDIA_VULKAN}.json`,
      )
      const emittedM1Path = join(
        repo,
        HARDWARE_RECEIPT_ROOT,
        FAMILY.BLENDER,
        `${HARDWARE_PROFILE.M1_METAL}.json`,
      )
      const checkFlags = blenderChecks.flatMap((check) => ["--gl-check", check])
      const suiteFlags = blenderSuites.flatMap((name) => ["--suite", name])
      const emitMatrix = (profile: HardwareProfile, matrix: FixtureMatrix, output: string) => {
        const { text } = emitHardwareReceipt({
          input: JSON.stringify(blenderReceiptInput(profile, buildCommit)),
          label: profile,
          matrixPath: writeMatrix(repo, matrix),
          glChecks: blenderChecks,
          suites: blenderSuites,
          policy: FIXTURE_POLICY,
        })
        mkdirSync(dirname(output), { recursive: true })
        writeFileSync(output, text)
      }
      emitMatrix(PC_NVIDIA_VULKAN, passingMatrix(PC_NVIDIA_VULKAN), emittedPcPath)
      const limited = limitedMatrix(repo, HARDWARE_PROFILE.M1_METAL)
      emitMatrix(HARDWARE_PROFILE.M1_METAL, limited, emittedM1Path)
      const releaseCommit = commitFile(
        repo,
        "release.txt",
        "release\n",
        "release commit descending from buildCommit",
      )
      const emitted = [emittedPcPath, emittedM1Path]
      const validateArgs = [cliPath, "validate"].concat(
        emitted,
        ["--family", FAMILY.BLENDER, "--wasm-sha256", `blender=${wasmSha256}`],
        ["--profile", PC_NVIDIA_VULKAN, "--profile", HARDWARE_PROFILE.M1_METAL],
        checkFlags,
        suiteFlags,
        ["--release-commit", releaseCommit, "--repo-root", repo],
      )
      const validate = () =>
        execFileSync(process.execPath, validateArgs, { cwd: repo, encoding: "utf8", stdio: "pipe" })

      // Four scenes satisfy the four-scene policy. The real policy refuses both receipts, whichever
      // comes first, until they name its own plans.
      const verifyFixture = (policy: HardwareRequirement, paths: readonly string[]) =>
        verifyHardwareQualification({
          family: FAMILY.BLENDER,
          requirement: policy,
          releasedWasmSha256: new Map([["blender", wasmSha256]]),
          receipts: paths.map((path) => ({ path, text: readFileSync(path, "utf8") })),
          isReleaseAncestor: () => true,
        })
      const realPolicy = QUALIFICATION_POLICY_BY_FAMILY[FAMILY.BLENDER].hardware
      const wrongPlan = /was not scored on the full scene plan in the hardware policy/
      expect(verifyFixture(FIXTURE_POLICY, emitted)).toHaveLength(2)
      for (const path of emitted) {
        const profiles = [JSON.parse(readFileSync(path, "utf8")).profile]
        expect(() => verifyFixture({ ...realPolicy, profiles }, [path])).toThrow(wrongPlan)
      }
      expect(validate).toThrow(wrongPlan)
      for (const path of emitted) {
        const receipt = JSON.parse(readFileSync(path, "utf8"))
        const profile = receipt.profile as HardwareProfile
        receipt.sceneInventorySha256 = realPolicy.sceneInventorySha256![profile]
        writeFileSync(path, JSON.stringify(receipt))
      }
      const validateOutput = validate()
      expect(JSON.parse(validateOutput)).toEqual({
        ok: true,
        family: FAMILY.BLENDER,
        releaseCommit,
        boundProfiles: [HARDWARE_PROFILE.PC_NVIDIA_VULKAN, HARDWARE_PROFILE.M1_METAL],
        knownLimitations: [
          {
            family: FAMILY.BLENDER,
            profile: HARDWARE_PROFILE.M1_METAL,
            suite: "eevee-render",
            limitation: "m1-metal-equal-depth",
            reason: expect.stringContaining("Metal on Apple M1"),
            skippedCount: 1,
            skippedTests: [LIMITED_SCENE],
          },
        ],
      })
      expect(readFileSync(emittedPcPath, "utf8")).toContain(`"family":"blender"`)

      // The CLI writes a family without a scene matrix as is. For Blender it holds the matrix to
      // the real 499-scene plan, which this four-scene fixture is not.
      const awkInput = JSON.parse(receiptFile(PC_NVIDIA_VULKAN).text)
      delete awkInput.verdict
      delete awkInput.sceneInventorySha256
      const awkInputPath = join(repo, "raw-awk.json")
      const awkOutputPath = join(repo, "out", "awk.json")
      writeFileSync(awkInputPath, JSON.stringify(awkInput))
      const awkArgs = ["emit", "--input", awkInputPath, "--output", awkOutputPath]
      execFileSync(process.execPath, [cliPath].concat(awkArgs), { cwd: repo })
      expect(JSON.parse(readFileSync(awkOutputPath, "utf8")).verdict).toBe(HARDWARE_VERDICT.PASS)
      const blenderInputPath = join(repo, "raw-blender.json")
      const blenderInput = blenderReceiptInput(PC_NVIDIA_VULKAN, buildCommit)
      writeFileSync(blenderInputPath, JSON.stringify(blenderInput))
      const matrixPath = writeMatrix(repo, passingMatrix(PC_NVIDIA_VULKAN))

      // Negative CLI checks: wrong sha, omitted --profile, omitted/duplicate --wasm-sha256, and trailing --output fail closed.
      const runCliExpectFailure = (cliArgs: readonly string[]) => {
        try {
          execFileSync(process.execPath, [cliPath, ...cliArgs], {
            cwd: repo,
            stdio: "pipe",
            encoding: "utf8",
          })
        } catch (error) {
          const stderr = (error as { readonly stderr?: string | Buffer }).stderr
          if (typeof stderr === "string") return stderr
          if (Buffer.isBuffer(stderr)) return stderr.toString("utf8")
          return ""
        }
        throw new Error(`Expected CLI to fail for args: ${cliArgs.join(" ")}`)
      }
      expect(
        runCliExpectFailure([
          "validate",
          emittedPcPath,
          emittedM1Path,
          "--family",
          FAMILY.BLENDER,
          "--wasm-sha256",
          `blender=${OTHER_SHA}`,
          "--profile",
          HARDWARE_PROFILE.PC_NVIDIA_VULKAN,
          ...checkFlags,
          ...suiteFlags,
          "--release-commit",
          releaseCommit,
          "--repo-root",
          repo,
        ]),
      ).toMatch(/matches the released wasm sha256/)
      expect(
        runCliExpectFailure([
          "validate",
          emittedPcPath,
          "--family",
          FAMILY.BLENDER,
          "--wasm-sha256",
          `blender=${OTHER_SHA}`,
          "--release-commit",
          releaseCommit,
          "--repo-root",
          repo,
        ]),
      ).toMatch(/validate requires at least one --profile/)
      expect(
        runCliExpectFailure([
          "validate",
          emittedPcPath,
          "--family",
          FAMILY.BLENDER,
          "--profile",
          HARDWARE_PROFILE.PC_NVIDIA_VULKAN,
          ...checkFlags,
          ...suiteFlags,
          "--release-commit",
          releaseCommit,
          "--repo-root",
          repo,
        ]),
      ).toMatch(/validate requires at least one --wasm-sha256/)
      expect(
        runCliExpectFailure([
          "validate",
          emittedPcPath,
          "--family",
          FAMILY.BLENDER,
          "--wasm-sha256",
          `blender=${wasmSha256}`,
          "--wasm-sha256",
          `blender=${OTHER_SHA}`,
          "--profile",
          HARDWARE_PROFILE.PC_NVIDIA_VULKAN,
          ...checkFlags,
          ...suiteFlags,
          "--release-commit",
          releaseCommit,
          "--repo-root",
          repo,
        ]),
      ).toMatch(/Duplicate --wasm-sha256 for program "blender"/)
      expect(
        runCliExpectFailure([
          "validate",
          emittedPcPath,
          "--family",
          FAMILY.BLENDER,
          "--wasm-sha256",
          `blender=${wasmSha256}`,
          "--profile",
          HARDWARE_PROFILE.PC_NVIDIA_VULKAN,
          ...checkFlags,
          ...suiteFlags,
          "--release-commit",
          "",
          "--repo-root",
          repo,
        ]),
      ).toMatch(/--release-commit/)
      expect(
        runCliExpectFailure([
          "validate",
          emittedPcPath,
          "--family",
          FAMILY.BLENDER,
          "--wasm-sha256",
          `blender=${wasmSha256}`,
          "--profile",
          HARDWARE_PROFILE.PC_NVIDIA_VULKAN,
          ...checkFlags,
          ...suiteFlags,
          "--repo-root",
          repo,
          "--release-commit",
        ]),
      ).toMatch(/--release-commit/)
      expect(
        runCliExpectFailure(["emit", "--input", blenderInputPath, "--matrix", matrixPath]),
      ).toMatch(/inventory is not the full plan in the hardware policy/)
      expect(runCliExpectFailure(["emit", "--input", emittedPcPath, "--output"])).toMatch(
        /--output/,
      )
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
