import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { FAMILY } from "../tools/release-schema.ts";
import { HARDWARE_VERDICT } from "./hardware-qualification-receipt.ts";
import {
  COMPARISON_SIDES,
  QUALIFICATION_POLICY_BY_FAMILY,
  HARDWARE_PROFILE,
  SCENE_MATRIX_SUITE,
  type ComparisonSide,
  type KnownLimitation,
} from "./qualification-policy.ts";
import {
  blenderReceiptInput,
  comparisonsOf,
  digest,
  emitMatrix,
  emitWritten,
  EXCLUDED_SCENE,
  failNative,
  failReference,
  KNOWN_FAILURE,
  knownFailureMatrix,
  launchOf,
  LIMITED_PIXELS,
  LIMITED_SCENE,
  limitedMatrix,
  loseFrame,
  loseWork,
  passingMatrix,
  PLANNED_SCENES,
  refuseComparison,
  sceneRun,
  toleratePixels,
  writeMatrix,
  type FixtureAttribution,
  type FixtureComparisons,
  type FixtureMatrix,
} from "./scene-matrix-fixture.ts";
import { scoreSceneMatrix } from "./scene-matrix.ts";

const { M1_METAL, PC_NVIDIA_VULKAN } = HARDWARE_PROFILE;
const SOURCE_COMMIT = "1".repeat(40);
const FAIL = { reference: failReference, native: failNative } as const;
const OTHER_SIDE = { reference: "native", native: "reference" } as const;
const OTHER_DIGEST = digest("something else");
const PASSING_SCENE = "hair/hair_info";
const FULL_PLAN = 499;
// The scene folders hold hundreds of files, which a busy disk writes slowly.
setDefaultTimeout(60_000);

let directory: string;
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "scene-matrix-"));
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function expectRefused(matrix: FixtureMatrix, message: RegExp): void {
  expect(() => emitMatrix(directory, matrix)).toThrow(message);
}

function bothSides<Case>(cases: readonly Case[]): readonly (Case & { side: ComparisonSide })[] {
  return COMPARISON_SIDES.flatMap((side) => cases.map((entry) => ({ ...entry, side })));
}

/** The scene stays in the counts as a failure, and the receipt says `fail`. */
function expectFailed(matrix: FixtureMatrix, failure: RegExp): void {
  const { verdict, suite, failures } = emitMatrix(directory, matrix);
  expect(verdict).toBe(HARDWARE_VERDICT.FAIL);
  const passed = FULL_PLAN - 1;
  expect(suite).toMatchObject({ planned: FULL_PLAN, passed, failed: 1, skipped: [] });
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatch(failure);
}

describe("scoring a scene matrix", () => {
  test("passes a clean run, including planned native exclusions", () => {
    expect(PLANNED_SCENES).toBe(FULL_PLAN);
    const matrix = passingMatrix(M1_METAL);
    expect(comparisonsOf(matrix, EXCLUDED_SCENE[M1_METAL]).native).toBeNull();
    const { verdict, suite } = emitMatrix(directory, matrix);
    expect(verdict).toBe(HARDWARE_VERDICT.PASS);
    expect(suite).toMatchObject({ planned: FULL_PLAN, passed: FULL_PLAN, failed: 0 });
    expect(suite).toMatchObject({ skipped: [], knownFailures: [] });
  });

  test("passes a comparison that tolerates a few pixels over the threshold", () => {
    const matrix = passingMatrix(M1_METAL);
    toleratePixels(comparisonsOf(matrix, PASSING_SCENE).native!, 2);
    expect(emitMatrix(directory, matrix).verdict).toBe(HARDWARE_VERDICT.PASS);
  });

  test("skips an attributed M1 failure without also counting it as passed", () => {
    const matrix = limitedMatrix(M1_METAL);
    const [attribution] = matrix.attributions;
    // The order of the attributed pixels does not matter.
    attribution!.native.pixels.reverse();
    const written = writeMatrix(directory, matrix);
    const input = blenderReceiptInput(M1_METAL, SOURCE_COMMIT);
    const { receipt, failures } = emitWritten(written, input);
    expect(receipt.verdict).toBe(HARDWARE_VERDICT.KNOWN_LIMITATION);
    expect(failures).toEqual([]);
    const suite = receipt.suites.find(({ name }) => name === SCENE_MATRIX_SUITE)!;
    expect(suite).toMatchObject({ planned: FULL_PLAN, passed: FULL_PLAN - 1, failed: 0 });
    const { reference, native } = LIMITED_PIXELS;
    expect(suite.skipped).toEqual([
      {
        test: LIMITED_SCENE,
        limitation: "m1-metal-equal-depth",
        image: attribution!.image,
        native: {
          image: attribution!.native.image,
          passed: false,
          failingPixels: native,
          attributedPixels: native,
        },
        reference: {
          image: attribution!.reference.image,
          passed: false,
          failingPixels: reference,
          attributedPixels: reference,
        },
        evidence: {
          file: "attribution-0.json",
          sha256: digest(readFileSync(written.attributions[0]!)),
        },
      },
    ]);
  });

  test("fails a scene that passes one comparison and fails the other", () => {
    for (const fail of [failReference, failNative]) {
      const matrix = passingMatrix(M1_METAL);
      fail(matrix, PASSING_SCENE, 3);
      expectFailed(matrix, /^hair\/hair_info: differs with no attribution$/);
    }
  });

  test("fails a scene that rendered no frame", () => {
    const matrix = passingMatrix(M1_METAL);
    loseFrame(matrix, PASSING_SCENE);
    expectFailed(matrix, /^hair\/hair_info: rendered no frame$/);
  });

  const obstacles = [
    "the frame is 255x256+0+0 with 4 channels, the image is 256x256+0+0 with 4 channels",
    "the frame is 512x256+0+0 with 4 channels, the image is 256x256+0+0 with 4 channels",
    "the frame is 256x256+0+0 with 3 channels, the image is 256x256+0+0 with 4 channels",
    "the frame cannot be read",
  ];
  for (const side of ["reference", "native"] as const) {
    test(`never skips a frame that cannot be compared with the ${side} image`, () => {
      for (const obstacle of obstacles) {
        const attributed = limitedMatrix(M1_METAL);
        refuseComparison(comparisonsOf(attributed, LIMITED_SCENE)[side]!, obstacle);
        // The evidence lists exactly the failing pixels in the record, of which there are none.
        attributed.attributions[0]![side].pixels = [];
        expectFailed(
          attributed,
          new RegExp(`^${LIMITED_SCENE}: ${side}: ${RegExp.escape(obstacle)}$`),
        );
      }
    });

    test(`fails a frame that only the ${side} image does not fit`, () => {
      // Blender's script passes a frame that is too large if the extra pixels are black.
      const matrix = passingMatrix(M1_METAL);
      refuseComparison(comparisonsOf(matrix, PASSING_SCENE)[side]!, obstacles[1]!);
      expectFailed(matrix, new RegExp(`^${PASSING_SCENE}: ${side}: the frame is 512x256`));
    });
  }

  test("keeps an unattributed M1 failure blocking beside a valid skip", () => {
    const matrix = limitedMatrix(M1_METAL);
    failNative(matrix, PASSING_SCENE, 1);
    const { verdict, suite } = emitMatrix(directory, matrix);
    expect(verdict).toBe(HARDWARE_VERDICT.FAIL);
    expect(suite).toMatchObject({ planned: FULL_PLAN, passed: FULL_PLAN - 2, failed: 1 });
    expect(suite.skipped).toHaveLength(1);
  });

  test("never skips on RTX", () => {
    const rtx = limitedMatrix(PC_NVIDIA_VULKAN);
    expectRefused(rtx, /attributions are unused: image_mipmap\/image_mipmap_large_tex/);
    const unattributed = knownFailureMatrix(PC_NVIDIA_VULKAN);
    failNative(unattributed, LIMITED_SCENE, LIMITED_PIXELS.native);
    const { verdict, suite, failures } = emitMatrix(directory, unattributed);
    expect(verdict).toBe(HARDWARE_VERDICT.FAIL);
    expect(suite).toMatchObject({ failed: 1, skipped: [] });
    expect(failures).toEqual(["image_mipmap/image_mipmap_large_tex: differs"]);
  });

  test("never skips a scene that desktop Blender does not render", () => {
    const scene = EXCLUDED_SCENE[M1_METAL];
    const matrix = passingMatrix(M1_METAL);
    failReference(matrix, scene, 72);
    expectFailed(matrix, /^texture\/image: differs from the reference/);

    matrix.attributions = limitedMatrix(M1_METAL).attributions;
    matrix.attributions[0]!.test = scene;
    expectRefused(matrix, /attributions are unused: texture\/image/);
  });
});

describe("a scene that the policy names as a known failure", () => {
  const { scene, limitation, pixels, largestDifference, maxError } = KNOWN_FAILURE;
  const worse = (reason: string) =>
    new RegExp(`^${scene}: worse than the known failure ${limitation}: ${reason}$`);
  /** One side as given and the other as the policy records it. */
  const matrixWith = (
    side: ComparisonSide,
    { passed, count, error }: { passed: boolean; count: number; error: number | null },
  ) => {
    const matrix = passingMatrix(PC_NVIDIA_VULKAN);
    FAIL[OTHER_SIDE[side]](matrix, scene, pixels, maxError);
    if (!passed) {
      FAIL[side](matrix, scene, count, error);
      return matrix;
    }
    toleratePixels(comparisonsOf(matrix, scene)[side]!, count, error);
    return matrix;
  };

  test("lists it by name on the RTX and counts it neither as passed nor as skipped", () => {
    const matrix = knownFailureMatrix(PC_NVIDIA_VULKAN);
    const { reference, native } = comparisonsOf(matrix, scene);
    const { verdict, suite, failures } = emitMatrix(directory, matrix);
    expect(verdict).toBe(HARDWARE_VERDICT.KNOWN_LIMITATION);
    expect(failures).toEqual([]);
    expect(suite).toMatchObject({ planned: FULL_PLAN, passed: FULL_PLAN - 1, failed: 0 });
    expect(suite.skipped).toEqual([]);
    const measured = { passed: false, failingPixels: pixels, largestDifference };
    expect(suite.knownFailures).toEqual([
      {
        test: scene,
        limitation,
        image: digest(`frame ${scene}`),
        reference: { image: reference.image, ...measured },
        native: { image: native!.image, ...measured },
        lostWork: null,
      },
    ]);
  });

  test("fails another scene on the RTX beside it", () => {
    const matrix = knownFailureMatrix(PC_NVIDIA_VULKAN);
    failReference(matrix, PASSING_SCENE, 1, maxError);
    const { verdict, suite, failures } = emitMatrix(directory, matrix);
    expect(verdict).toBe(HARDWARE_VERDICT.FAIL);
    expect(suite).toMatchObject({ passed: FULL_PLAN - 2, failed: 1 });
    expect(suite.knownFailures).toHaveLength(1);
    expect(failures).toEqual([`${PASSING_SCENE}: differs`]);
  });

  test("fails the same scene on the M1", () => {
    expectFailed(
      knownFailureMatrix(M1_METAL),
      /^integrator\/shading_offset: differs with no attribution$/,
    );
  });

  const excesses = [
    { count: pixels + 1, error: maxError, reason: "21 failing pixels, recorded 20" },
    { count: 1, error: 16 / 255, reason: "largest difference 16, recorded 15" },
  ];
  const passing = excesses.map((excess) => ({ passed: true, ...excess }));
  const failing = excesses.map((excess) => ({ passed: false, ...excess }));
  const worseCases = bothSides(passing.concat(failing));
  for (const { side, reason, ...compared } of worseCases) {
    const verdict = compared.passed ? "passes" : "fails";
    test(`fails it when the ${side} side ${verdict} with ${reason}`, () => {
      expectFailed(matrixWith(side, compared), worse(`${side}: ${reason}`));
    });
  }

  const contradictions = bothSides([
    { passed: false, count: 0, error: 0, reason: "failed with no failing pixels" },
    { passed: true, count: 1, error: 0, reason: "has failing pixels but no largest difference" },
    { passed: true, count: 1, error: null, reason: "has failing pixels but no largest difference" },
  ]);
  for (const { side, reason, ...compared } of contradictions) {
    const { count, error } = compared;
    test(`refuses a ${side} side with ${count} pixels and maxError ${error} that ${reason}`, () => {
      expectRefused(matrixWith(side, compared), new RegExp(`shading_offset\\.${side} ${reason}$`));
    });
  }

  for (const side of COMPARISON_SIDES) {
    test(`lists it when the ${side} side has no difference at all`, () => {
      const matrix = matrixWith(side, { passed: true, count: 0, error: null });
      const { verdict, suite } = emitMatrix(directory, matrix);
      expect(verdict).toBe(HARDWARE_VERDICT.KNOWN_LIMITATION);
      const same = { passed: true, failingPixels: 0, largestDifference: null };
      expect(suite.knownFailures[0]![side]).toMatchObject(same);
    });
  }

  test("still lists it when it improves but fails", () => {
    const matrix = passingMatrix(PC_NVIDIA_VULKAN);
    failReference(matrix, scene, pixels - 4, maxError);
    const { verdict, suite } = emitMatrix(directory, matrix);
    expect(verdict).toBe(HARDWARE_VERDICT.KNOWN_LIMITATION);
    expect(suite.knownFailures[0]).toMatchObject({
      reference: { passed: false, failingPixels: pixels - 4 },
      native: { passed: true },
    });
  });

  test("stops when it passes, so that the entry gets deleted", () => {
    expectRefused(
      passingMatrix(PC_NVIDIA_VULKAN),
      /known failures pass now, delete their entries from the hardware policy: integrator\/shading_offset \(rtx-shading-offset-rounding\)/,
    );
  });

  test("fails it without a frame or with one that cannot be compared", () => {
    const lost = passingMatrix(PC_NVIDIA_VULKAN);
    loseFrame(lost, scene);
    expectFailed(lost, /^integrator\/shading_offset: rendered no frame$/);
    const unfit = knownFailureMatrix(PC_NVIDIA_VULKAN);
    refuseComparison(comparisonsOf(unfit, scene).native!, "the frame cannot be read");
    expectFailed(unfit, /^integrator\/shading_offset: native: the frame cannot be read$/);
  });
});

describe("work that the policy says a scene loses", () => {
  const scene = PASSING_SCENE;
  const [category] = scene.split("/") as [string];
  const DISPATCH = "wink-gl: warning: dispatch declined (11 storage buffers, the device takes 10)";
  const PLACE = "wink-gl: warning: declined at gex_wgpu_gs_draw_slice:1";
  const OTHER = "wink-gl: warning: dispatch declined (12 storage buffers, the device takes 10)";
  const recorded = { failingPixels: 9, largestDifference: 15 };
  const limitation: KnownLimitation = {
    id: "lost-dispatch",
    reason: "The device has too few storage buffers.",
    profile: M1_METAL,
    suite: SCENE_MATRIX_SUITE,
    adapter: { vendor: "apple", architecture: "metal-3" },
    scene: {
      test: scene,
      recorded: { reference: recorded, native: recorded },
      lostWork: [DISPATCH, PLACE],
    },
  };
  /** The scene fails as recorded, and its launch prints `messages`. */
  const matrixLosing = (messages: readonly string[]) => {
    const matrix = passingMatrix(M1_METAL);
    for (const fail of Object.values(FAIL)) fail(matrix, scene, 9, KNOWN_FAILURE.maxError);
    if (messages.length > 0) loseWork(matrix, category, launchOf(matrix, scene), messages);
    return matrix;
  };
  const score = (matrix: FixtureMatrix, limitations: readonly KnownLimitation[] = [limitation]) => {
    const { sceneFolders: folders, attributions } = writeMatrix(directory, matrix);
    const run = sceneRun(M1_METAL);
    const inventorySha256 =
      QUALIFICATION_POLICY_BY_FAMILY[FAMILY.BLENDER].hardware.sceneInventorySha256![M1_METAL];
    return scoreSceneMatrix({ folders, attributions, run, inventorySha256, limitations });
  };

  test("lists the scene with its messages and the digest of the log", () => {
    // Another order of the same messages is the same loss.
    const matrix = matrixLosing([PLACE, DISPATCH]);
    const log = matrix.folders[category]!.logs[launchOf(matrix, scene)]!;
    const { failed, passed, knownFailures } = score(matrix);
    expect({ failed, passed }).toEqual({ failed: 0, passed: FULL_PLAN - 1 });
    expect(knownFailures).toHaveLength(1);
    expect(knownFailures[0]).toMatchObject({
      test: scene,
      lostWork: { messages: [DISPATCH, PLACE], logSha256: digest(log) },
    });
  });

  test("still fails another scene of the same launch by its pixels", () => {
    const matrix = matrixLosing([DISPATCH, PLACE]);
    const { blends } = matrix.folders[category]!.telemetry[launchOf(matrix, scene)]!;
    const names = (blends as string[]).map((blend) => `${category}/${blend.replace(".blend", "")}`);
    const neighbour = names.find((name) => name !== scene)!;
    failReference(matrix, neighbour, 1, KNOWN_FAILURE.maxError);
    expect(score(matrix).failures).toEqual([`${neighbour}: differs`]);
  });

  const unknown = "lost work that the policy does not name";
  const missing = "did not lose what the policy names";
  const refusals: readonly (readonly [string, readonly string[], string])[] = [
    ["one loss more", [DISPATCH, PLACE, OTHER], `${unknown}: ${OTHER}`],
    ["the same loss twice", [DISPATCH, PLACE, DISPATCH], `${unknown}: ${DISPATCH}`],
    ["one loss less", [DISPATCH], `${missing}: ${PLACE}`],
    ["another reason", [OTHER, PLACE], `${unknown}: ${OTHER}`],
  ];
  for (const [name, messages, reason] of refusals) {
    test(`refuses ${name}`, () => {
      expect(() => score(matrixLosing(messages))).toThrow(reason);
    });
  }

  test("refuses a run without the loss, with or without a log", () => {
    const matrix = matrixLosing([]);
    expect(() => score(matrix)).toThrow(/no such file/);
    loseWork(matrix, category, launchOf(matrix, scene), []);
    expect(() => score(matrix)).toThrow(`${missing}: ${DISPATCH} | ${PLACE}`);
  });

  test("refuses the loss in another launch or in a probe", () => {
    const launch = launchOf(matrixLosing([]), scene);
    for (const other of [launch - 1, launch + 2]) {
      const matrix = matrixLosing([DISPATCH, PLACE]);
      loseWork(matrix, category, other, [DISPATCH, PLACE]);
      expect(() => score(matrix)).toThrow(`${unknown}: ${DISPATCH} | ${PLACE}`);
    }
  });

  test("refuses the loss without an entry that covers this GPU", () => {
    expect(() => score(matrixLosing([DISPATCH, PLACE]), [])).toThrow(unknown);
  });

  test("refuses a log that does not hold as many losses as the script counted", () => {
    const matrix = matrixLosing([DISPATCH, PLACE]);
    matrix.folders[category]!.logs[launchOf(matrix, scene)] = DISPATCH;
    expect(() => score(matrix)).toThrow(/lost 2, but its log has 1$/);
  });

  test("stops when the scene passes, so that the entry gets deleted", () => {
    const matrix = passingMatrix(M1_METAL);
    loseWork(matrix, category, launchOf(matrix, scene), [DISPATCH, PLACE]);
    expect(() => score(matrix)).toThrow(/known failures pass now, delete their entries/);
  });
});

describe("attributions that do not match the scored run", () => {
  const cases: readonly [
    string,
    RegExp,
    (record: FixtureAttribution, scored: FixtureComparisons, matrix: FixtureMatrix) => void,
  ][] = [
    [
      "the 15 reference pixels that only a comparison of bytes misses",
      /reference pixels \(1824 attributed, 1839 failing\)/,
      ({ reference }) => reference.pixels.splice(1824),
    ],
    [
      "one unattributed native pixel",
      /native pixels \(1819 attributed, 1820 failing\)/,
      ({ native }) => native.pixels.pop(),
    ],
    [
      "the right number of pixels in the wrong place",
      /reference pixels \(1839 attributed, 1839 failing\)/,
      ({ reference }) => (reference.pixels[0] = [255, 255]),
    ],
    [
      "a pixel listed twice in place of another",
      /native pixels \(1820 attributed, 1820 failing\)/,
      ({ native }) => (native.pixels[0] = native.pixels[1]!),
    ],
    [
      "an unattributed pixel in a comparison that passes",
      /reference pixels \(0 attributed, 1 failing\)/,
      ({ reference }, scored, { folders }) => {
        reference.pixels = [];
        toleratePixels(scored.reference, 1);
        const [entry] = folders.image_mipmap!.summary.categories;
        Object.assign(entry!.vsReference, {
          passed: 1,
          passedTests: ["image_mipmap_large_tex"],
          failed: 0,
          failedTests: [],
          verifyFailed: 0,
          verifyFailedTests: [],
        });
        entry!.exitCode = 0;
      },
    ],
    ["another native image", /native image/, ({ native }) => (native.image = OTHER_DIGEST)],
    ["another reference", /reference image/, ({ reference }) => (reference.image = OTHER_DIGEST)],
    ["another frame", /frame/, (record) => (record.image = OTHER_DIGEST)],
    ["another limitation", /limitation/, (record) => (record.limitation = "sampler-stripe")],
    ["a capture from an older build", /run/, ({ run }) => (run.wasmSha256 = OTHER_DIGEST)],
    ["another browser", /run/, ({ run }) => (run.browser.version = "160.0.0.0")],
    ["another adapter", /run/, ({ run }) => (run.adapter.description = "Apple M2")],
  ];
  for (const [name, mismatch, change] of cases) {
    test(`fails the scene for ${name}`, () => {
      const matrix = limitedMatrix(M1_METAL);
      change(matrix.attributions[0]!, comparisonsOf(matrix, LIMITED_SCENE), matrix);
      const prefix = `^${LIMITED_SCENE}: attribution does not match: `;
      expectFailed(matrix, new RegExp(`${prefix}${mismatch.source}$`));
    });
  }

  test("refuses an attribution whose scene passes, is unplanned or is listed twice", () => {
    const passing = passingMatrix(M1_METAL);
    passing.attributions = limitedMatrix(M1_METAL).attributions;
    expectRefused(passing, /attributions are unused: image_mipmap\/image_mipmap_large_tex/);

    const unplanned = limitedMatrix(M1_METAL);
    unplanned.attributions[0]!.test = "hair/gone";
    expectRefused(unplanned, /attributions are unused: hair\/gone/);

    const repeated = limitedMatrix(M1_METAL);
    repeated.attributions.push(repeated.attributions[0]!);
    expectRefused(repeated, /attributions contains duplicate scene "image_mipmap/);
  });

  test("refuses evidence in another form", () => {
    const changes: readonly [RegExp, (record: FixtureAttribution) => void][] = [
      [/attribution-0\.json\.schema mismatch/, (record) => (record.schema = "other/1")],
      [
        /unknown field "attributedPixels"/,
        (record) => Object.assign(record, { attributedPixels: 1839 }),
      ],
      [
        /reference\.pixels must be an array/,
        ({ reference }) => Object.assign(reference, { pixels: 1839 }),
      ],
      [
        /native\.pixels\[0\] must be \[x, y\]/,
        ({ native }) => Object.assign(native.pixels, { 0: [1] }),
      ],
    ];
    for (const [message, change] of changes) {
      const matrix = limitedMatrix(M1_METAL);
      change(matrix.attributions[0]!);
      expectRefused(matrix, message);
    }
  });
});

describe("folders that cannot be scored", () => {
  const input = blenderReceiptInput(PC_NVIDIA_VULKAN, SOURCE_COMMIT);

  test("refuses a run without one planned scene", () => {
    const matrix = passingMatrix(PC_NVIDIA_VULKAN);
    const scene = "shadow_min_pool_size";
    const { frames, telemetry, summary } = matrix.folders.shadow!;
    const [entry] = summary.categories;
    delete frames[scene];
    delete entry!.comparisons[scene];
    entry!.vsReference.passedTests = Object.keys(frames);
    entry!.vsReference.passed -= 1;
    telemetry[1]!.blends = Object.keys(frames).map((name) => `${name}.blend`);
    expectRefused(
      matrix,
      /not the full plan in the hardware policy: their digest is [0-9a-f]{64}, expected 5292de61/,
    );
  });

  test("refuses folders that the check rejects, and says why", () => {
    const written = writeMatrix(directory, passingMatrix(PC_NVIDIA_VULKAN));
    const [first, ...rest] = written.sceneFolders;
    expect(() => emitWritten({ sceneFolders: rest }, input)).toThrow(
      /not a complete set:\nno accepted folder for attributes on nvidia\/ampere$/,
    );
    writeFileSync(join(first!, "summary.json"), "{}");
    expect(() => emitWritten(written, input)).toThrow(
      /scene-attributes: summary\.json does not match the record\n/,
    );
  });

  test("leaves out an interrupted folder beside the finished one", () => {
    const written = writeMatrix(directory, passingMatrix(M1_METAL));
    const interrupted = join(directory, "scene-hair.unfinished-1");
    mkdirSync(interrupted);
    writeFileSync(join(interrupted, "summary.json"), "{}");
    const sceneFolders = written.sceneFolders.concat(interrupted);
    const m1Input = blenderReceiptInput(M1_METAL, SOURCE_COMMIT);
    expect(emitWritten({ sceneFolders }, m1Input).receipt.verdict).toBe(HARDWARE_VERDICT.PASS);
  });

  test("refuses folders from another browser than the receipt names", () => {
    const matrix = passingMatrix(PC_NVIDIA_VULKAN);
    for (const folder of Object.values(matrix.folders)) folder.browserVersion = "162.0.0.0";
    expectRefused(matrix, /ran in browser 162\.0\.0\.0 but the receipt says 161\.0\.8219\.4/);
  });

  test("refuses missing evidence", () => {
    const written = writeMatrix(directory, limitedMatrix(M1_METAL));
    renameSync(written.attributions[0]!, `${written.attributions[0]!}.moved`);
    const m1Input = blenderReceiptInput(M1_METAL, SOURCE_COMMIT);
    expect(() => emitWritten(written, m1Input)).toThrow(/ENOENT/);
  });
});

describe("what emit accepts beside the scene folders", () => {
  const input = blenderReceiptInput(M1_METAL, SOURCE_COMMIT);

  test("requires the scene folders and refuses hand-supplied scene totals", () => {
    expect(() => emitWritten({}, input)).toThrow(/blender requires scene folders/);
    const counts = { planned: 4, passed: 4, failed: 0, skipped: [], knownFailures: [] };
    const totals = { name: SCENE_MATRIX_SUITE, ...counts };
    const supplied = { ...input, suites: input.suites.concat(totals) };
    for (const written of [{}, writeMatrix(directory, passingMatrix(M1_METAL))]) {
      expect(() => emitWritten(written, supplied)).toThrow(/supplies totals for "eevee-render"/);
    }
  });

  test("refuses a supplied verdict, and scene folders for a family without the suite", () => {
    const written = writeMatrix(directory, limitedMatrix(M1_METAL));
    const verdict = HARDWARE_VERDICT.PASS;
    expect(() => emitWritten(written, { ...input, verdict })).toThrow(/unknown field "verdict"/);
    const awk = { ...input, family: FAMILY.AWK };
    const { sceneFolders, attributions } = written;
    for (const extra of [{ sceneFolders }, { attributions }]) {
      expect(() => emitWritten(extra, awk)).toThrow(/awk has no "eevee-render" suite to score/);
    }
  });

  test("refuses a skip handed to another suite", () => {
    const written = writeMatrix(directory, limitedMatrix(M1_METAL));
    const { suites } = emitWritten(written, input).receipt;
    const [first, ...rest] = input.suites;
    const smuggled = { ...first!, planned: 11, skipped: suites.at(-1)!.skipped };
    expect(() => emitWritten(written, { ...input, suites: [smuggled, ...rest] })).toThrow(
      /skips tests in "gui-first-light" that no known limitation covers/,
    );
  });
});
