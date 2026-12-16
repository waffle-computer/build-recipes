import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, test } from "bun:test"
import { FAMILY } from "../tools/release-schema.ts"
import {
  HARDWARE_RECEIPT_ROOT,
  HARDWARE_RECEIPT_SCHEMA,
  HARDWARE_VERDICT,
  verifyHardwareQualification,
  type HardwareReceiptFile,
  type VerifyHardwareQualificationOptions,
} from "./hardware-qualification-receipt.ts"
import { verifyCommittedHardwareReceipts } from "./program-release.ts"
import {
  HARDWARE_PROFILE,
  NO_HARDWARE_REQUIREMENT,
  type HardwareProfile,
  type HardwareRequirement,
} from "./qualification-policy.ts"

const RELEASED_SHA = "a".repeat(64)
const OTHER_SHA = "b".repeat(64)
const ANCESTOR_COMMIT = "1".repeat(40)
const UNRELATED_COMMIT = "2".repeat(40)
const PROGRAM_ID = "awk"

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
    suites: [{ name: "conformance", passed: 12, failed: 0 }],
    benchmarks: { frameMs: 7.5 },
    verdict: HARDWARE_VERDICT.PASS,
    ...overrides,
  }
  return {
    path: `${HARDWARE_RECEIPT_ROOT}/${FAMILY.AWK}/${profile}.json`,
    text: `${JSON.stringify(receipt, null, 2)}\n`,
  }
}

const REQUIRED_GL_CHECK = "framebufferComplete"
const REQUIRED_SUITE = "conformance"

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
    expect(() =>
      verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { verdict: HARDWARE_VERDICT.FAIL })]),
    ).toThrow(/verdict is "fail"/)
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
        { suites: [{ name: "conformance", passed: 11, failed: 1 }] },
        /passes with failing suites: conformance/,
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
      [
        { suites: [{ name: REQUIRED_SUITE, passed: 0, failed: 0 }] },
        /passes with suites that ran no tests: conformance/,
      ],
      [
        { suites: [{ name: "smoke", passed: 4, failed: 0 }] },
        /missing required suites: conformance/,
      ],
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
      const check = (commit: string): void =>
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
})
