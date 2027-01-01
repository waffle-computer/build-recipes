import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { FAMILY } from "../tools/release-schema.ts";
import {
  HARDWARE_RECEIPT_ROOT,
  HARDWARE_RECEIPT_SCHEMA,
  HARDWARE_VERDICT,
  reportKnownLimitations,
  verifyHardwareQualification,
  type HardwareReceiptFile,
  type VerifyHardwareQualificationOptions,
} from "./hardware-qualification-receipt.ts";
import { summarizeKnownFailure } from "./known-scene-failure.ts";
import { verifyCommittedHardwareReceipts } from "./program-release.ts";
import {
  BLENDER_HARDWARE_GL_CHECKS,
  BLENDER_HARDWARE_SUITES,
  COMPARISON_SIDES,
  HARDWARE_PROFILE,
  NO_HARDWARE_REQUIREMENT,
  QUALIFICATION_POLICY_BY_FAMILY,
  type HardwareProfile,
  type HardwareRequirement,
  type KnownLimitation,
  type RecordedDifference,
} from "./qualification-policy.ts";
import {
  blenderReceiptInput,
  failAsPolicyRecords,
  failNative,
  KNOWN_FAILURE,
  passingMatrix,
  writeMatrix,
  type FixtureMatrix,
} from "./scene-matrix-fixture.ts";

const RELEASED_SHA = "a".repeat(64);
const OTHER_SHA = "b".repeat(64);
const ANCESTOR_COMMIT = "1".repeat(40);
const UNRELATED_COMMIT = "2".repeat(40);
const PROGRAM_ID = "awk";
const REQUIRED_GL_CHECK = "framebufferComplete";
const REQUIRED_SUITE = "conformance";
// The scene folders hold hundreds of files, which a busy disk writes slowly.
setDefaultTimeout(60_000);

function suite(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  const none = { failed: 0, skipped: [], knownFailures: [] };
  const merged = { name: REQUIRED_SUITE, passed: 10, ...none, ...overrides };
  const { passed, failed, skipped, knownFailures } = merged;
  return { planned: passed + failed + skipped.length + knownFailures.length, ...merged };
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
  };
  return {
    path: `${HARDWARE_RECEIPT_ROOT}/${FAMILY.AWK}/${profile}.json`,
    text: `${JSON.stringify(receipt, null, 2)}\n`,
  };
}

function requirement(
  profiles: readonly HardwareProfile[],
  overrides: Partial<HardwareRequirement> = {},
): HardwareRequirement {
  return { profiles, glChecks: [REQUIRED_GL_CHECK], suites: [REQUIRED_SUITE], ...overrides };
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
  };
  return verifyHardwareQualification(options);
}

describe("hardware qualification receipts", () => {
  test("binds a passing receipt for each required profile to the released artifact", () => {
    const bound = verify(
      [receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN), receiptFile(HARDWARE_PROFILE.M1_METAL)],
      [HARDWARE_PROFILE.PC_NVIDIA_VULKAN, HARDWARE_PROFILE.M1_METAL],
    );
    expect(bound.map((receipt) => receipt.profile)).toEqual([
      HARDWARE_PROFILE.PC_NVIDIA_VULKAN,
      HARDWARE_PROFILE.M1_METAL,
    ]);
  });

  test("requires nothing from families without hardware profiles", () => {
    expect(verify([], [], NO_HARDWARE_REQUIREMENT)).toEqual([]);
  });

  test("rejects a missing required profile", () => {
    expect(() =>
      verify(
        [receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN)],
        [HARDWARE_PROFILE.PC_NVIDIA_VULKAN, HARDWARE_PROFILE.M1_METAL],
      ),
    ).toThrow(/awk: missing hardware receipt for required profile "m1-metal"/);
  });

  test("rejects a receipt for a different wasm sha256", () => {
    expect(() =>
      verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { wasmSha256: OTHER_SHA })]),
    ).toThrow(/no "pc-nvidia-vulkan" hardware receipt matches the released wasm sha256/);
  });

  test("rejects a receipt for a program the release does not ship", () => {
    expect(() =>
      verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { program: "gawk" })]),
    ).toThrow(/matches the released wasm sha256/);
  });

  test("rejects a source commit that is not an ancestor of the release commit", () => {
    expect(() =>
      verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { sourceCommit: UNRELATED_COMMIT })]),
    ).toThrow(/sourceCommit 2{40} is not an ancestor of the release commit/);
  });

  test("rejects a failing verdict", () => {
    const failing = { verdict: HARDWARE_VERDICT.FAIL, suites: [suite({ failed: 1 })] };
    expect(() => verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, failing)])).toThrow(
      /verdict is "fail"$/,
    );
  });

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
        /planned disagrees with its passed, failed, skipped and known failing/,
      ],
    ];
    for (const [overrides, message] of cases) {
      expect(() => verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, overrides)])).toThrow(
        message,
      );
    }
  });

  test("rejects a pass verdict with empty or incomplete evidence", () => {
    const gl = (checks: Readonly<Record<string, boolean>>) => ({
      gl: { version: "3.3", profile: "core", checks },
    });
    const cases: readonly [Readonly<Record<string, unknown>>, RegExp][] = [
      [gl({}), /passes with no GL checks/],
      [gl({ depthTexture: true }), /missing required GL checks: framebufferComplete/],
      [{ suites: [suite({ passed: 0 })] }, /passes with suites that ran no tests: conformance/],
      [{ suites: [suite({ name: "smoke" })] }, /missing required suites: conformance/],
    ];
    for (const [overrides, message] of cases) {
      expect(() => verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, overrides)])).toThrow(
        message,
      );
    }
  });

  test("rejects a hardware requirement that names no evidence to check", () => {
    const receipts = [receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN)];
    expect(() => verify(receipts, [HARDWARE_PROFILE.PC_NVIDIA_VULKAN], { glChecks: [] })).toThrow(
      /names profiles but no required GL checks/,
    );
    expect(() => verify(receipts, [HARDWARE_PROFILE.PC_NVIDIA_VULKAN], { suites: [] })).toThrow(
      /names profiles but no required suites/,
    );
  });

  test("only parses stale receipts for earlier artifacts of the same profile", () => {
    const bound = verify([
      receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, {
        wasmSha256: OTHER_SHA,
        sourceCommit: UNRELATED_COMMIT,
        suites: [suite({ failed: 1 })],
        verdict: HARDWARE_VERDICT.FAIL,
      }),
      receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN),
    ]);
    expect(bound).toHaveLength(1);
    expect(bound[0]!.wasmSha256).toBe(RELEASED_SHA);
  });

  test("rejects receipts filed under another family, unknown profiles and unknown keys", () => {
    expect(() =>
      verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { family: FAMILY.TAR })]),
    ).toThrow(/belongs to family tar/);
    expect(() => verify([receiptFile("intel-arc" as HardwareProfile)])).toThrow(
      /profile is unknown: "intel-arc"/,
    );
    expect(() =>
      verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { notes: "looked fine" })]),
    ).toThrow(/notes/);
  });

  test("rejects a suite listed twice", () => {
    const suites = [suite(), suite()];
    expect(() => verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { suites })])).toThrow(
      /duplicate suite "conformance"/,
    );
  });

  test("rejects receipts of the previous schema", () => {
    const schema = "waffle-hardware-qualification/2";
    expect(() => verify([receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { schema })])).toThrow(
      /schema mismatch/,
    );
  });
});

const M1_ADAPTER = {
  vendor: "apple",
  architecture: "metal-3",
  description: "Apple M1",
  limits: {},
};
const LIMITATION: KnownLimitation = {
  id: "equal-depth",
  reason: "Depth moves by one step.",
  profile: HARDWARE_PROFILE.M1_METAL,
  suite: REQUIRED_SUITE,
  adapter: { vendor: M1_ADAPTER.vendor, architecture: M1_ADAPTER.architecture },
};

function side(pixels: number, overrides: Readonly<Record<string, unknown>> = {}) {
  const image = "d".repeat(64);
  return {
    image,
    passed: pixels === 0,
    failingPixels: pixels,
    attributedPixels: pixels,
    ...overrides,
  };
}

function skip(test: string, overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    test,
    limitation: LIMITATION.id,
    image: "c".repeat(64),
    native: side(72),
    reference: side(0),
    evidence: { file: "scene.json", sha256: "e".repeat(64) },
    ...overrides,
  };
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
  });
}

describe("the scene plan a receipt was scored on", () => {
  const plan = "d".repeat(64);
  const otherPlan = "e".repeat(64);
  const { M1_METAL, PC_NVIDIA_VULKAN } = HARDWARE_PROFILE;
  const sceneInventorySha256 = { [PC_NVIDIA_VULKAN]: plan, [M1_METAL]: otherPlan };
  const check = (scored: string | null, policy: Partial<HardwareRequirement>) =>
    verify([receiptFile(PC_NVIDIA_VULKAN, { sceneInventorySha256: scored })], undefined, policy);

  test("accepts the policy's digest for the receipt's own profile", () => {
    expect(check(plan, { sceneInventorySha256 })[0]!.sceneInventorySha256).toBe(plan);
  });

  test("rejects another profile's plan, a missing plan and a plan the policy does not have", () => {
    const mismatch = /was not scored on the full scene plan in the hardware policy/;
    expect(() => check(otherPlan, { sceneInventorySha256 })).toThrow(mismatch);
    expect(() => check(null, { sceneInventorySha256 })).toThrow(mismatch);
    expect(() => check(plan, {})).toThrow(mismatch);
    expect(() => check("full", { sceneInventorySha256 })).toThrow(/sceneInventorySha256/);
  });
});

describe("skips for a known limitation", () => {
  const profiles = [HARDWARE_PROFILE.M1_METAL];
  const verifyLimited = (
    receipt: HardwareReceiptFile,
    knownLimitation: KnownLimitation = LIMITATION,
  ) => verify([receipt], profiles, { knownLimitations: [knownLimitation] });

  test("accepts covered skips and names them without counting them as passed", () => {
    const bound = verifyLimited(limitedReceipt([skip("hair/a"), skip("hair/b")]));
    expect(bound[0]!.verdict).toBe(HARDWARE_VERDICT.KNOWN_LIMITATION);
    expect(bound[0]!.suites[0]).toMatchObject({ planned: 12, passed: 10, failed: 0 });
    expect(reportKnownLimitations(bound, [LIMITATION])).toEqual([
      {
        family: FAMILY.AWK,
        profile: HARDWARE_PROFILE.M1_METAL,
        suite: REQUIRED_SUITE,
        limitation: LIMITATION.id,
        reason: LIMITATION.reason,
        skippedCount: 2,
        skippedTests: ["hair/a", "hair/b"].map((test) => ({
          test,
          evidence: { file: "scene.json", sha256: "e".repeat(64) },
        })),
        knownFailures: [],
      },
    ]);
  });

  test("rejects every skip once the policy entry is deleted", () => {
    expect(() => verify([limitedReceipt([skip("hair/a")])], profiles)).toThrow(
      /skips tests in "conformance" that no known limitation covers: hair\/a/,
    );
  });

  test("rejects a skip on another profile, suite, adapter or limitation", () => {
    const uncovered = /no known limitation covers: hair\/a/;
    const rows = [skip("hair/a")];
    const policies: readonly Partial<KnownLimitation>[] = [
      { profile: HARDWARE_PROFILE.PC_NVIDIA_VULKAN },
      { suite: "smoke" },
      { adapter: { vendor: "nvidia", architecture: M1_ADAPTER.architecture } },
      { adapter: { vendor: M1_ADAPTER.vendor, architecture: "metal-4" } },
      { id: "sampler-stripe" },
    ];
    for (const override of policies) {
      expect(() => verifyLimited(limitedReceipt(rows), { ...LIMITATION, ...override })).toThrow(
        uncovered,
      );
    }
    expect(() =>
      verify([limitedReceipt(rows, HARDWARE_PROFILE.PC_NVIDIA_VULKAN)], undefined, {
        knownLimitations: [LIMITATION],
      }),
    ).toThrow(uncovered);
  });

  test("rejects an RTX failure beside a valid M1 skip", () => {
    const rtx = receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, {
      suites: [suite({ failed: 1 })],
      verdict: HARDWARE_VERDICT.FAIL,
    });
    expect(() =>
      verify(
        [limitedReceipt([skip("hair/a")]), rtx],
        [HARDWARE_PROFILE.M1_METAL, HARDWARE_PROFILE.PC_NVIDIA_VULKAN],
        { knownLimitations: [LIMITATION] },
      ),
    ).toThrow(/pc-nvidia-vulkan\.json verdict is "fail"/);
  });

  test("still requires passing tests, GL checks and zero errors beside a skip", () => {
    const rows = [skip("hair/a")];
    const cases: readonly [Readonly<Record<string, unknown>>, RegExp][] = [
      [{ suites: [suite({ passed: 0, skipped: rows })] }, /suites that ran no tests/],
      [{ errors: { webgpu: 1, bindFailed: 0 } }, /WebGPU errors/],
      [
        { gl: { version: "4.6", profile: "core", checks: { [REQUIRED_GL_CHECK]: false } } },
        /failing GL checks/,
      ],
    ];
    for (const [overrides, message] of cases) {
      expect(() => verifyLimited(limitedReceipt(rows, undefined, overrides))).toThrow(message);
    }
  });

  test("rejects rows and verdicts that contradict each other", () => {
    const row = skip("hair/a");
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
    ];
    for (const [receipt, message] of cases) {
      expect(() => verifyLimited(receipt)).toThrow(message);
    }
  });

  test("grants only these known failures in the whole release policy", () => {
    const granted = Object.entries(QUALIFICATION_POLICY_BY_FAMILY).filter(
      ([, policy]) => policy.hardware.knownLimitations,
    );
    expect(granted.map(([family]) => family)).toEqual([FAMILY.BLENDER]);
    const entries = granted[0]![1].hardware.knownLimitations!;
    expect(new Set(entries.map(({ id }) => id)).size).toBe(entries.length);
    for (const { suite: name, profile, adapter } of entries) {
      expect(name).toBe("eevee-render");
      expect(adapter).toEqual(
        profile === HARDWARE_PROFILE.M1_METAL
          ? { vendor: "apple", architecture: "metal-3" }
          : { vendor: "nvidia", architecture: "ampere" },
      );
    }
    const measured = ({ failingPixels, largestDifference }: RecordedDifference) =>
      `${failingPixels}, ${largestDifference}`;
    const rows = entries.map(({ id, profile, scene }) => {
      if (!scene) return `${id}: ${profile} | skips`;
      const { reference, native } = scene.recorded;
      return `${id}: ${profile} | ${scene.test} | ${measured(reference)} | ${measured(native)}`;
    });
    expect(rows).toEqual([
      "rtx-shading-offset-rounding: pc-nvidia-vulkan | integrator/shading_offset | 18, 15 | 18, 15",
      "rtx-hair-close-up-thin-lines: pc-nvidia-vulkan | hair/hair_close_up | 227, 24 | 227, 24",
      "m1-hair-close-up-thin-lines: m1-metal | hair/hair_close_up | 945, 73 | 946, 73",
      "m1-shading-offset-rounding: m1-metal | integrator/shading_offset | 40, 23 | 40, 23",
      "m1-true-displacement-image-metal: m1-metal | displacement/true_displacement_image | 32, 30 | 0, 6",
      "m1-lightprobe-planar-native-metal: m1-metal | lightprobe/lightprobe_planar | 0, 3 | 74, 52",
      "m1-vector-displacement-tangent-storage-buffers: m1-metal | displacement/vector_displacement_tangent | 2097, 50 | 2120, 50",
    ]);
    const losing = entries.filter(({ scene }) => scene?.lostWork);
    expect(losing.map(({ id, scene }) => [id, scene!.lostWork])).toEqual([
      [
        "m1-vector-displacement-tangent-storage-buffers",
        [
          "wink-gl: warning: dispatch declined (11 storage buffers, the device takes 10 per stage)",
          "wink-gl: warning: declined at gex_wgpu_gs_draw_slice:47173",
        ],
      ],
    ]);
  });
});

describe("known failures at release", () => {
  const { PC_NVIDIA_VULKAN, M1_METAL } = HARDWARE_PROFILE;
  const RTX_ADAPTER = {
    vendor: "nvidia",
    architecture: "ampere",
    description: "RTX 3060 Ti",
    limits: {},
  };
  const recorded = { failingPixels: 20, largestDifference: 15 };
  const named: KnownLimitation = {
    id: "rounding",
    reason: "Two depths round apart.",
    profile: PC_NVIDIA_VULKAN,
    suite: REQUIRED_SUITE,
    adapter: { vendor: RTX_ADAPTER.vendor, architecture: RTX_ADAPTER.architecture },
    scene: { test: "integrator/a", recorded: { reference: recorded, native: recorded } },
  };
  const measured = { image: "d".repeat(64), passed: false, ...recorded };
  const row = (overrides: Readonly<Record<string, unknown>> = {}) => ({
    test: "integrator/a",
    limitation: named.id,
    image: "c".repeat(64),
    reference: measured,
    native: measured,
    lostWork: null,
    ...overrides,
  });
  const receiptWith = (
    knownFailures: readonly unknown[],
    profile: HardwareProfile = PC_NVIDIA_VULKAN,
    adapter: Readonly<Record<string, unknown>> = RTX_ADAPTER,
  ) =>
    receiptFile(profile, {
      adapter,
      suites: [suite({ knownFailures })],
      verdict: knownFailures.length > 0 ? HARDWARE_VERDICT.KNOWN_LIMITATION : HARDWARE_VERDICT.PASS,
    });
  const verifyNamed = (receipt: HardwareReceiptFile, profile: HardwareProfile = PC_NVIDIA_VULKAN) =>
    verify([receipt], [profile], { knownLimitations: [named] });

  test("reports the scene by name with its numbers and the reason", () => {
    const bound = verifyNamed(receiptWith([row()]));
    expect(bound[0]!.suites[0]).toMatchObject({ planned: 11, passed: 10, failed: 0 });
    expect(reportKnownLimitations(bound, [LIMITATION, named])).toEqual([
      {
        family: FAMILY.AWK,
        profile: PC_NVIDIA_VULKAN,
        suite: REQUIRED_SUITE,
        limitation: named.id,
        reason: named.reason,
        skippedCount: 0,
        skippedTests: [],
        knownFailures: [row()],
      },
    ]);
  });

  test("rejects another scene, another limitation, and the same scene on the M1", () => {
    const uncovered = /lists known failures in "conformance" that the policy does not name/;
    expect(() => verifyNamed(receiptWith([row(), row({ test: "integrator/b" })]))).toThrow(
      uncovered,
    );
    expect(() => verifyNamed(receiptWith([row({ limitation: LIMITATION.id })]))).toThrow(uncovered);
    expect(() => verifyNamed(receiptWith([row()], M1_METAL, M1_ADAPTER), M1_METAL)).toThrow(
      uncovered,
    );
  });

  test("rejects a skip under an entry that names a scene", () => {
    const skipped = [skip("integrator/a", { limitation: named.id })];
    const receipt = receiptFile(PC_NVIDIA_VULKAN, {
      adapter: RTX_ADAPTER,
      suites: [suite({ skipped, knownFailures: [row({ test: "integrator/a" })] })],
      verdict: HARDWARE_VERDICT.KNOWN_LIMITATION,
    });
    expect(() => verifyNamed(receipt)).toThrow(/no known limitation covers: integrator\/a/);
  });

  const noPixels = /failed with no failing pixels$/;
  const noDifference = /has failing pixels but no largest difference$/;
  const rejected: readonly [string, Readonly<Record<string, unknown>>, RegExp][] = [
    ["21 failing pixels", { failingPixels: 21 }, /: 21 failing pixels, recorded 20/],
    ["a difference of 16", { largestDifference: 16 }, /: largest difference 16, recorded 15/],
    ["a failure without pixels", { failingPixels: 0, largestDifference: 0 }, noPixels],
    ["a difference of zero", { largestDifference: 0 }, noDifference],
    ["an unknown difference", { largestDifference: null }, noDifference],
    [
      "21 pixels in a pass",
      { passed: true, failingPixels: 21 },
      /: 21 failing pixels, recorded 20/,
    ],
    [
      "a difference of 16 in a pass",
      { passed: true, failingPixels: 1, largestDifference: 16 },
      /: largest difference 16, recorded 15/,
    ],
    ["an unknown difference in a pass", { passed: true, largestDifference: null }, noDifference],
  ];
  const rejectedSides = COMPARISON_SIDES.flatMap((side) =>
    rejected.map(([name, change, message]) => ({ side, name, change, message })),
  );
  for (const { side, name, change, message } of rejectedSides) {
    test(`rejects ${name} on the ${side} side alone`, () => {
      const receipt = receiptWith([row({ [side]: { ...measured, ...change } })]);
      expect(() => verifyNamed(receipt)).toThrow(message);
    });
  }

  const messages = ["wink-gl: warning: no dispatch", "wink-gl: warning: declined at a:1"] as const;
  const losing: KnownLimitation = { ...named, scene: { ...named.scene!, lostWork: messages } };
  const lost = (found: readonly string[]) =>
    row({ lostWork: { messages: found, logSha256: "e".repeat(64) } });
  const verifyLosing = (failure: unknown, entry: KnownLimitation = losing) =>
    verify([receiptWith([failure])], [PC_NVIDIA_VULKAN], { knownLimitations: [entry] });

  test("accepts and reports exactly the lost work that the entry names", () => {
    const bound = verifyLosing(lost(messages));
    expect(reportKnownLimitations(bound, [losing])[0]!.knownFailures).toEqual([lost(messages)]);
    expect(summarizeKnownFailure(bound[0]!.suites[0]!.knownFailures[0]!)).toEndWith(
      `; lost work: ${messages.join(" | ")}`,
    );
  });

  const [dispatch, place] = messages;
  const rejectedLosses: readonly (readonly [string, unknown, string])[] = [
    ["one loss more", lost([dispatch, place, place]), `lost ${dispatch} | ${place} | ${place}`],
    ["one loss less", lost([dispatch]), `lost ${dispatch}, recorded`],
    ["another reason", lost(["wink-gl: warning: no draw", place]), "lost wink-gl: warning: no dr"],
    ["no loss", row(), "lost nothing, recorded"],
    ["an empty list", lost([]), "lostWork names no message"],
  ];
  for (const [name, failure, message] of rejectedLosses) {
    test(`rejects ${name} where the entry names lost work`, () => {
      expect(() => verifyLosing(failure)).toThrow(message);
    });
  }

  test("checks the second of two scenes under one ID by its own messages and pixels", () => {
    const second = "integrator/b";
    const other: KnownLimitation = { ...losing, scene: { ...losing.scene!, test: second } };
    const verifyBoth = (change: Readonly<Record<string, unknown>>) =>
      verify(
        [receiptWith([lost(messages), { ...lost(messages), test: second, ...change }])],
        [PC_NVIDIA_VULKAN],
        { knownLimitations: [losing, other] },
      );
    expect(() => verifyBoth({})).not.toThrow();
    const { lostWork } = lost(["wink-gl: error: something else", place]);
    expect(() => verifyBoth({ lostWork })).toThrow(/integrator\/b is worse .*something else/);
    expect(() => verifyBoth({ native: { ...measured, failingPixels: 21 } })).toThrow(
      /integrator\/b is worse .*native: 21 failing pixels, recorded 20/,
    );
  });

  test("rejects lost work that the entry does not name", () => {
    expect(() => verifyLosing(lost(messages), named)).toThrow(/recorded nothing/);
  });

  test("rejects a row whose two sides both claim a failure without a difference", () => {
    const nothing = { ...measured, failingPixels: 0, largestDifference: 0 };
    const receipt = receiptWith([row({ reference: nothing, native: nothing })]);
    expect(() => verifyNamed(receipt)).toThrow(noPixels);
  });

  for (const side of COMPARISON_SIDES) {
    test(`accepts a ${side} side with no difference at all`, () => {
      const same = { ...measured, passed: true, failingPixels: 0, largestDifference: null };
      expect(() => verifyNamed(receiptWith([row({ [side]: same })]))).not.toThrow();
    });
  }

  test("rejects a receipt without the scene, and a row for a scene that passed", () => {
    expect(() => verifyNamed(receiptWith([]))).toThrow(
      /does not list integrator\/a as a known failure \(rounding\)/,
    );
    const passed = { ...measured, passed: true };
    expect(() => verifyNamed(receiptWith([row({ reference: passed, native: passed })]))).toThrow(
      /lists "integrator\/a", which passed/,
    );
    expect(() => verifyNamed(receiptWith([row(), row()]))).toThrow(
      /duplicate scene "integrator\/a"/,
    );
  });
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commitFile(repo: string, path: string, text: string, message: string): string {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
  git(repo, ["add", path]);
  git(repo, ["commit", "-q", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function trackedBlobsAt(repo: string, commit: string): ReadonlyMap<string, string> {
  const lines = git(repo, ["ls-tree", "-r", commit]).split("\n");
  return new Map(
    lines.map((line) => {
      const [meta, path] = line.split("\t") as [string, string];
      return [path, meta.split(" ")[2]!];
    }),
  );
}

test("emit prints what this run measured beside what the policy recorded", () => {
  const directory = mkdtempSync(join(tmpdir(), "hardware-receipt-emit-"));
  try {
    const matrix = failAsPolicyRecords(passingMatrix(HARDWARE_PROFILE.PC_NVIDIA_VULKAN));
    failNative(matrix, KNOWN_FAILURE.scene, 16, 9 / 255);
    const input = join(directory, "raw.json");
    writeFileSync(input, JSON.stringify(blenderReceiptInput(matrix.profile, ANCESTOR_COMMIT)));
    const cli = resolve(import.meta.dirname, "hardware-qualification-receipt.ts");
    const args = [cli, "emit", "--input", input, "--output", join(directory, "receipt.json")];
    const { status, stderr } = spawnSync(
      process.execPath,
      args.concat(
        writeMatrix(directory, matrix).sceneFolders,
        BLENDER_HARDWARE_GL_CHECKS.flatMap((check) => ["--gl-check", check]),
        BLENDER_HARDWARE_SUITES.flatMap((name) => ["--suite", name]),
      ),
      { encoding: "utf8" },
    );
    expect(status).toBe(0);
    const entry = QUALIFICATION_POLICY_BY_FAMILY[FAMILY.BLENDER].hardware.knownLimitations!.find(
      ({ profile, scene }) => profile === matrix.profile && scene?.test === KNOWN_FAILURE.scene,
    )!;
    const { failingPixels } = entry.scene!.recorded.reference;
    expect(stderr).toStartWith(
      `known failure: integrator/shading_offset. This run: reference ${failingPixels} pixels over the limit, largest difference 15 of 255; native 16 pixels over the limit, largest difference 9 of 255. ${entry.reason}\n`,
    );
    expect(entry.reason).toContain(`When this was recorded, ${failingPixels} pixels`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("committed hardware receipts at release assembly", () => {
  test("reads receipts from the release commit tree and checks sourceCommit ancestry", () => {
    const repo = mkdtempSync(join(tmpdir(), "hardware-receipt-git-"));
    try {
      git(repo, ["init", "-q", "-b", "main"]);
      git(repo, ["config", "user.email", "test@waffleos.dev"]);
      git(repo, ["config", "user.name", "Hardware Receipt Test"]);
      const builtAt = commitFile(repo, "packages/awk/recipe.txt", "awk\n", "build awk");
      git(repo, ["checkout", "-q", "-b", "side"]);
      const sideCommit = commitFile(repo, "notes.txt", "side\n", "unrelated side branch");
      git(repo, ["checkout", "-q", "main"]);
      const receiptPath = `${HARDWARE_RECEIPT_ROOT}/${FAMILY.AWK}/pc-nvidia-vulkan.json`;
      const receiptText = (sourceCommit: string): string =>
        receiptFile(HARDWARE_PROFILE.PC_NVIDIA_VULKAN, { sourceCommit }).text;
      const releaseCommit = commitFile(repo, receiptPath, receiptText(builtAt), "record receipt");
      const sideReceiptRelease = commitFile(
        repo,
        receiptPath,
        receiptText(sideCommit),
        "record receipt from a side branch",
      );
      const check = (commit: string) =>
        verifyCommittedHardwareReceipts({
          repoRoot: repo,
          releaseCommit: commit,
          trackedBlobs: trackedBlobsAt(repo, commit),
          family: FAMILY.AWK,
          releasedWasmSha256: new Map([[PROGRAM_ID, RELEASED_SHA]]),
          requirement: requirement([HARDWARE_PROFILE.PC_NVIDIA_VULKAN]),
        });

      // The receipt commit itself descends from the build commit; equality is not required.
      expect(() => check(releaseCommit)).not.toThrow();
      expect(() => check(sideReceiptRelease)).toThrow(/is not an ancestor of the release commit/);
      expect(() => check(builtAt)).toThrow(/missing hardware receipt for required profile/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("rejects duplicate profiles and supports the emit/validate CLI for blender", () => {
    const blenderChecks = BLENDER_HARDWARE_GL_CHECKS;
    const blenderSuites = BLENDER_HARDWARE_SUITES;
    const { wasmSha256 } = blenderReceiptInput(HARDWARE_PROFILE.M1_METAL, ANCESTOR_COMMIT);
    const { PC_NVIDIA_VULKAN } = HARDWARE_PROFILE;
    const repeated = [PC_NVIDIA_VULKAN, PC_NVIDIA_VULKAN];
    expect(() => verify([], repeated)).toThrow(/duplicate entry "pc-nvidia-vulkan"/);

    // Exercise the real emit + validate CLI end-to-end against a temporary Git repo.
    const cliPath = resolve(import.meta.dirname, "hardware-qualification-receipt.ts");
    const repo = mkdtempSync(join(tmpdir(), "hardware-receipt-cli-"));
    try {
      git(repo, ["init", "-q", "-b", "main"]);
      git(repo, ["config", "user.email", "test@waffleos.dev"]);
      git(repo, ["config", "user.name", "Hardware Receipt CLI Test"]);
      const buildCommit = commitFile(repo, "packages/blender/recipe.txt", "blender\n", "build");
      const emittedPcPath = join(
        repo,
        HARDWARE_RECEIPT_ROOT,
        FAMILY.BLENDER,
        `${HARDWARE_PROFILE.PC_NVIDIA_VULKAN}.json`,
      );
      const emittedM1Path = join(
        repo,
        HARDWARE_RECEIPT_ROOT,
        FAMILY.BLENDER,
        `${HARDWARE_PROFILE.M1_METAL}.json`,
      );
      const checkFlags = blenderChecks.flatMap((check) => ["--gl-check", check]);
      const suiteFlags = blenderSuites.flatMap((name) => ["--suite", name]);
      const runCli = (args: readonly string[]) =>
        execFileSync(process.execPath, [cliPath].concat(args), {
          cwd: repo,
          encoding: "utf8",
          stdio: "pipe",
        });
      const emitMatrix = (matrix: FixtureMatrix, output: string) => {
        const { sceneFolders, attributions } = writeMatrix(repo, matrix);
        const input = `${output}.input`;
        mkdirSync(dirname(output), { recursive: true });
        writeFileSync(input, JSON.stringify(blenderReceiptInput(matrix.profile, buildCommit)));
        runCli(
          ["emit", "--input", input, "--output", output].concat(
            attributions.flatMap((path) => ["--attribution", path]),
            sceneFolders,
            checkFlags,
            suiteFlags,
          ),
        );
      };
      emitMatrix(failAsPolicyRecords(passingMatrix(PC_NVIDIA_VULKAN)), emittedPcPath);
      emitMatrix(failAsPolicyRecords(passingMatrix(HARDWARE_PROFILE.M1_METAL)), emittedM1Path);
      const releaseCommit = commitFile(
        repo,
        "release.txt",
        "release\n",
        "release commit descending from buildCommit",
      );
      const validateArgs = ["validate"].concat(
        [emittedPcPath, emittedM1Path],
        ["--family", FAMILY.BLENDER, "--wasm-sha256", `blender=${wasmSha256}`],
        ["--profile", PC_NVIDIA_VULKAN, "--profile", HARDWARE_PROFILE.M1_METAL],
        checkFlags,
        suiteFlags,
        ["--release-commit", releaseCommit, "--repo-root", repo],
      );
      const { knownLimitations, ...validated } = JSON.parse(runCli(validateArgs));
      expect(validated).toEqual({
        ok: true,
        family: FAMILY.BLENDER,
        releaseCommit,
        boundProfiles: [HARDWARE_PROFILE.PC_NVIDIA_VULKAN, HARDWARE_PROFILE.M1_METAL],
      });
      // Every entry of the policy is used once, by the scene it names.
      const { hardware } = QUALIFICATION_POLICY_BY_FAMILY[FAMILY.BLENDER];
      const byProfile = hardware.knownLimitations!.toSorted(
        (a, b) => hardware.profiles.indexOf(a.profile) - hardware.profiles.indexOf(b.profile),
      );
      const expected = byProfile.map(({ id, profile, suite: name, reason, scene }) => ({
        family: FAMILY.BLENDER,
        profile,
        suite: name,
        limitation: id,
        reason,
        skippedCount: 0,
        skippedTests: [],
        knownFailures: [expect.objectContaining({ test: scene!.test, limitation: id })],
      }));
      expect(knownLimitations).toEqual(expected);
      expect(readFileSync(emittedPcPath, "utf8")).toContain(`"family": "blender"`);

      // The CLI writes a family without a scene matrix as is. Blender needs its scene folders.
      const awkInput = JSON.parse(receiptFile(PC_NVIDIA_VULKAN).text);
      delete awkInput.verdict;
      delete awkInput.sceneInventorySha256;
      const awkInputPath = join(repo, "raw-awk.json");
      const awkOutputPath = join(repo, "out", "awk.json");
      writeFileSync(awkInputPath, JSON.stringify(awkInput));
      const awkArgs = ["emit", "--input", awkInputPath, "--output", awkOutputPath];
      runCli(awkArgs);
      expect(JSON.parse(readFileSync(awkOutputPath, "utf8")).verdict).toBe(HARDWARE_VERDICT.PASS);
      const blenderInputPath = `${emittedPcPath}.input`;

      // Negative CLI checks: wrong sha, omitted --profile, omitted/duplicate --wasm-sha256, and trailing --output fail closed.
      const runCliExpectFailure = (cliArgs: readonly string[]) => {
        try {
          runCli(cliArgs);
        } catch (error) {
          const stderr = (error as { readonly stderr?: string | Buffer }).stderr;
          if (typeof stderr === "string") return stderr;
          if (Buffer.isBuffer(stderr)) return stderr.toString("utf8");
          return "";
        }
        throw new Error(`Expected CLI to fail for args: ${cliArgs.join(" ")}`);
      };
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
      ).toMatch(/matches the released wasm sha256/);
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
      ).toMatch(/validate requires at least one --profile/);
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
      ).toMatch(/validate requires at least one --wasm-sha256/);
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
      ).toMatch(/Duplicate --wasm-sha256 for program "blender"/);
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
      ).toMatch(/--release-commit/);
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
      ).toMatch(/--release-commit/);
      expect(runCliExpectFailure(["emit", "--input", blenderInputPath])).toMatch(
        /blender requires scene folders for "eevee-render"/,
      );
      expect(runCliExpectFailure(["emit", "--input", emittedPcPath, "--output"])).toMatch(
        /--output/,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
