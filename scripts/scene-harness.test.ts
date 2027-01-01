import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { HARDWARE_PROFILE } from "./qualification-policy.ts";
import {
  categoryOf,
  comparisonsOf,
  digest,
  dropOutput,
  emitMatrix,
  EXCLUDED_SCENE,
  failNative,
  failReference,
  LIMITED_SCENE,
  limitedMatrix,
  loseWork,
  passingMatrix,
  toleratePixels,
  type FixtureFolder,
  type FixtureMatrix,
} from "./scene-matrix-fixture.ts";

const { M1_METAL, PC_NVIDIA_VULKAN } = HARDWARE_PROFILE;
const OTHER_DIGEST = digest("something else");
const PASSING_SCENE = "hair/hair_info";
const PASSING_TEST = "hair_info";
const PROBE = 0;
const FIRST_BATCH = 1;
// The scene folders hold hundreds of files, which a busy disk writes slowly.
setDefaultTimeout(60_000);

let directory: string;
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "scene-harness-"));
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function expectRefused(matrix: FixtureMatrix, message: RegExp): void {
  expect(() => emitMatrix(directory, matrix)).toThrow(message);
}

interface TamperCase {
  readonly name: string;
  readonly message: RegExp;
  readonly change: (hair: FixtureFolder, matrix: FixtureMatrix) => void;
}

function testRefusals(cases: readonly TamperCase[]): void {
  for (const { name, message, change } of cases) {
    test(`refuses ${name}`, () => {
      const matrix = passingMatrix(M1_METAL);
      change(matrix.folders.hair!, matrix);
      expectRefused(matrix, message);
    });
  }
}

describe("a summary from another build or adapter", () => {
  testRefusals([
    {
      name: "a run of another guest",
      message: /summary\.json ran guest [0-9a-f]{64} but the receipt says [0-9a-f]{64}$/,
      change: (_, { folders }) => {
        for (const { summary } of Object.values(folders)) summary.blenderSha256 = OTHER_DIGEST;
      },
    },
    {
      name: "a summary from another vendor's adapter",
      message: /summary\.json\.adapter is nvidia\/metal-3 but the receipt says apple\/metal-3$/,
      change: ({ summary: { adapter } }) => {
        adapter.page.vendor = "nvidia";
        adapter.worker.vendor = "nvidia";
      },
    },
    {
      name: "a summary from another architecture",
      message: /summary\.json\.adapter is apple\/metal-4 but the receipt says apple\/metal-3$/,
      change: ({ summary: { adapter } }) => {
        adapter.page.architecture = "metal-4";
        adapter.worker.architecture = "metal-4";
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
        adapter.page.isFallbackAdapter = true;
        adapter.worker.isFallbackAdapter = true;
      },
    },
  ]);
});

describe("outcomes that the script recorded", () => {
  testRefusals([
    {
      name: "a summary that lost a scene which ran",
      message: /summary\.json has no outcome for scenes that ran: hair\/hair_info$/,
      change: ({ frames }, matrix) => {
        const { vsReference, comparisons } = categoryOf(matrix, "hair");
        vsReference.passedTests = vsReference.passedTests.filter((name) => name !== PASSING_TEST);
        vsReference.passed -= 1;
        delete comparisons[PASSING_TEST];
        delete frames[PASSING_TEST];
      },
    },
    {
      name: "a summary naming a scene that never ran",
      message: /records "hair\/ghost", which .*scene-hair\/telemetry\.jsonl never ran$/,
      change: ({ frames }, matrix) => {
        const { vsReference, comparisons } = categoryOf(matrix, "hair");
        vsReference.passedTests.push("ghost");
        vsReference.passed += 1;
        const { reference } = comparisons[PASSING_TEST]!;
        comparisons.ghost = { reference, native: null };
        frames.ghost = "ghost";
      },
    },
    {
      name: "a scene with two outcomes",
      message: /vsReference contains duplicate scene "hair_info"$/,
      change: (_, matrix) => {
        failReference(matrix, PASSING_SCENE, 5);
        const { vsReference } = categoryOf(matrix, "hair");
        vsReference.passedTests.push(PASSING_TEST);
        vsReference.passed += 1;
      },
    },
    {
      name: "an outcome list that does not match its count",
      message: /vsReference\.passed is 15 but it lists 14 tests$/,
      change: (_, matrix) => categoryOf(matrix, "hair").vsReference.passedTests.pop(),
    },
    {
      name: "a failure with no recorded cause",
      message: /vsReference\.failedTests disagrees with its lists of failure causes$/,
      change: (_, matrix) => {
        const { vsReference } = categoryOf(matrix, "hair");
        vsReference.failedTests.push(PASSING_TEST);
        vsReference.failed += 1;
      },
    },
    {
      name: "a comparison that disagrees with the outcome",
      message: /comparisons\.hair_info\.reference disagrees with verifyFailed$/,
      change: (_, matrix) => {
        failReference(matrix, PASSING_SCENE, 5);
        comparisonsOf(matrix, PASSING_SCENE).reference.passed = true;
      },
    },
    {
      name: "a failed comparison without failing pixels",
      message: /comparisons\.hair_info\.native failed with no failing pixels$/,
      change: (_, matrix) => failNative(matrix, PASSING_SCENE, 0),
    },
    {
      name: "pixels over the limit with a largest difference of zero",
      message: /comparisons\.hair_info\.native has failing pixels but no largest difference$/,
      change: (_, matrix) => failNative(matrix, PASSING_SCENE, 20, 0),
    },
    {
      name: "pixels over the limit with no largest difference, in a comparison that passed",
      message: /comparisons\.hair_info\.reference has failing pixels but no largest difference$/,
      change: (_, matrix) =>
        toleratePixels(comparisonsOf(matrix, PASSING_SCENE).reference, 1, null),
    },
    {
      name: "a comparison that passed although it was not possible",
      message: /comparisons\.hair_info\.native passed without a comparison$/,
      change: (_, matrix) => {
        comparisonsOf(matrix, PASSING_SCENE).native!.incomparable = "the frame cannot be read";
      },
    },
    {
      name: "a rendered frame that was not compared",
      message: /comparisons\.hair_info is passed, unlike its comparisons$/,
      change: (_, matrix) => {
        delete categoryOf(matrix, "hair").comparisons[PASSING_TEST];
      },
    },
    {
      name: "an outcome whose frame is not in the record",
      message: /comparisons\.hair_info is passed, unlike its frame$/,
      change: ({ frames }) => {
        delete frames[PASSING_TEST];
      },
    },
    {
      name: "a comparison of a scene with no outcome",
      message: /comparisons names scenes with no outcome: ghost$/,
      change: (_, matrix) => {
        const { comparisons } = categoryOf(matrix, "hair");
        comparisons.ghost = comparisons[PASSING_TEST]!;
      },
    },
    {
      name: "a scene that lost its native comparison",
      message: /comparisons\.hair_info\.native is not the comparison with the listed image$/,
      change: (_, matrix) => {
        comparisonsOf(matrix, PASSING_SCENE).native = null;
      },
    },
    {
      name: "a comparison with another native image",
      message: /comparisons\.hair_info\.native is not the comparison with the listed image$/,
      change: (_, matrix) => {
        comparisonsOf(matrix, PASSING_SCENE).native!.image = OTHER_DIGEST;
      },
    },
    {
      name: "a native comparison of a scene that desktop Blender does not render",
      message: /comparisons\.image\.native is not the comparison with the listed image$/,
      change: (_, matrix) => {
        const { native } = comparisonsOf(matrix, PASSING_SCENE);
        comparisonsOf(matrix, EXCLUDED_SCENE[M1_METAL]).native = native;
      },
    },
  ]);

  test("refuses an exit code that the test results do not explain", () => {
    for (const exitCode of [1, 2, -9]) {
      const matrix = passingMatrix(M1_METAL);
      categoryOf(matrix, "hair").exitCode = exitCode;
      expectRefused(
        matrix,
        new RegExp(`exitCode is ${exitCode}, but its test results account for 0`),
      );
    }
    const failing = passingMatrix(M1_METAL);
    failReference(failing, PASSING_SCENE, 5);
    expect(emitMatrix(directory, failing).suite.failed).toBe(1);
    categoryOf(failing, "hair").exitCode = 0;
    expectRefused(failing, /exitCode is 0, but its test results account for 1/);
  });

  test("refuses an outcome for a frame that its batch did not write", () => {
    const disagrees = (scene: string) =>
      new RegExp(`telemetry\\.jsonl on whether "${scene}" rendered a frame`);
    const passing = passingMatrix(PC_NVIDIA_VULKAN);
    dropOutput(passing, PASSING_SCENE);
    expectRefused(passing, disagrees(PASSING_SCENE));

    const limited = limitedMatrix(M1_METAL);
    dropOutput(limited, LIMITED_SCENE);
    expectRefused(limited, disagrees(LIMITED_SCENE));

    // Another batch writing the same file name does not vouch for this one.
    const elsewhere = passingMatrix(PC_NVIDIA_VULKAN);
    dropOutput(elsewhere, PASSING_SCENE);
    const other = elsewhere.folders.hair!.telemetry.at(-1)!;
    other.outputFiles = (other.outputFiles as string[]).concat(`/x/tmp_${PASSING_TEST}0001.png`);
    expectRefused(elsewhere, disagrees(PASSING_SCENE));
  });

  test("refuses a frame that the script says was never written", () => {
    for (const outcome of ["crashed", "noOutput"] as const) {
      const matrix = passingMatrix(M1_METAL);
      failReference(matrix, PASSING_SCENE, 5);
      const { vsReference } = categoryOf(matrix, "hair");
      Object.assign(vsReference, { verifyFailed: 0, verifyFailedTests: [] });
      Object.assign(vsReference, { [outcome]: 1, [`${outcome}Tests`]: [PASSING_TEST] });
      expectRefused(matrix, new RegExp(`hair_info is ${outcome}, unlike its frame$`));
    }
  });
});

describe("runs that did not end cleanly", () => {
  test("refuses any unclean invocation, even beside passing scenes", () => {
    const problems: readonly [Readonly<Record<string, unknown>>, string][] = [
      [{ exitCode: 124, timedOut: true }, "non-zero exit,timeout"],
      [{ exitCode: 1 }, "non-zero exit"],
      [{ crashed: true }, "crash"],
      [{ webgpuErrors: 1 }, "WebGPU errors"],
      [{ bindFailed: 1 }, "failed bindings"],
      [{ pageErrorCount: 1 }, "page errors"],
    ];
    const subjects = ["\\(probe\\)", "\\(hair: hair_basemesh_intercept\\.blend,.*\\)"];
    for (const [index, subject] of subjects.entries()) {
      for (const [change, problem] of problems) {
        const matrix = passingMatrix(PC_NVIDIA_VULKAN);
        Object.assign(matrix.folders.hair!.telemetry[index]!, change);
        expectRefused(matrix, new RegExp(`${subject} did not end cleanly: ${problem}$`));
      }
    }
  });

  test("refuses a nonzero total in the summary beside clean telemetry", () => {
    const totals = ["webgpuErrors", "bindFailed", "pageErrors", "timedOut", "crashed"];
    for (const total of totals) {
      const matrix = passingMatrix(PC_NVIDIA_VULKAN);
      categoryOf(matrix, "hair").telemetry[total] = 1;
      expectRefused(
        matrix,
        new RegExp(`categories\\[0\\]\\.telemetry did not end cleanly: ${total}$`),
      );
    }
  });

  test("refuses lost work that the policy does not name, even beside passing scenes", () => {
    for (const [launch, subject] of ["probe", "hair: hair_basemesh_intercept"].entries()) {
      const matrix = passingMatrix(PC_NVIDIA_VULKAN);
      loseWork(matrix, "hair", launch, ["wink-gl: warning: no blit"]);
      const reason = "lost work that the policy does not name: wink-gl: warning: no blit$";
      expectRefused(matrix, new RegExp(`\\(${subject}.*\\) ${reason}`));
    }
  });

  test("refuses a total of declined draws that the telemetry does not add up to", () => {
    const matrix = passingMatrix(PC_NVIDIA_VULKAN);
    categoryOf(matrix, "hair").telemetry.drawDeclined = 1;
    expectRefused(matrix, /has 0 declined draws but the harness counted 1$/);
  });

  testRefusals([
    {
      name: "a lost probe line",
      message: /telemetry\.jsonl has 5 invocations but the harness counted 6$/,
      change: ({ telemetry }) => telemetry.shift(),
    },
    {
      name: "a scene that two invocations ran",
      message: /telemetry\.jsonl contains duplicate scene "hair\/hair_basemesh_intercept"$/,
      change: ({ telemetry }) => {
        telemetry[PROBE] = telemetry[FIRST_BATCH]!;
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
      message: /names "hair_close_up", which is not a \.blend file$/,
      change: ({ telemetry }) =>
        (telemetry[FIRST_BATCH]!.blends = ["hair_basemesh_intercept.blend", "hair_close_up"]),
    },
  ]);
});

describe("files that do not belong together", () => {
  test("refuses a summary beside another category's telemetry", () => {
    const matrix = passingMatrix(M1_METAL);
    const { hair, sss } = matrix.folders;
    // Give both the same number of invocations, so only the scenes can tell them apart.
    hair!.telemetry = sss!.telemetry;
    categoryOf(matrix, "hair").telemetry.invocations = sss!.telemetry.length;
    expectRefused(
      matrix,
      /scene-hair\/summary\.json records "hair\/hair_basemesh_intercept", which/,
    );
  });
});
