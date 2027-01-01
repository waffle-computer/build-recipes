import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readNativeImages } from "../packages/blender/tests/scenes/check-scenes.ts";
import { FAMILY } from "../tools/release-schema.ts";
import { emitHardwareReceipt, HARDWARE_RECEIPT_SCHEMA } from "./hardware-qualification-receipt.ts";
import {
  BLENDER_HARDWARE_GL_CHECKS,
  BLENDER_HARDWARE_SUITES,
  HARDWARE_PROFILE,
  QUALIFICATION_POLICY_BY_FAMILY,
  SCENE_MATRIX_SUITE,
  type HardwareProfile,
  type KnownLimitation,
} from "./qualification-policy.ts";
import type { Comparison } from "./scene-harness.ts";
import { SCENE_ATTRIBUTION_SCHEMA, type SceneRun } from "./scene-matrix.ts";

const SCENES_DIRECTORY = join(import.meta.dirname, "../packages/blender/tests/scenes");
const HARNESS = [
  "run-scenes.py",
  "launch-blender.py",
  "browser-daemon.ts",
  "wink-log.ts",
  "test-inputs.json",
];
const SCENES_PER_LAUNCH = 5;

/** A scene without a native image on both GPUs' lists, by profile. */
export const EXCLUDED_SCENE = {
  [HARDWARE_PROFILE.PC_NVIDIA_VULKAN]: "shadow/shadow_min_pool_size",
  [HARDWARE_PROFILE.M1_METAL]: "texture/image",
} as const;
/** Counts that Blender's comparison gave for a recorded M1 frame of this scene. */
export const LIMITED_SCENE = "image_mipmap/image_mipmap_large_tex";
export const LIMITED_PIXELS = { reference: 1839, native: 1820 } as const;
/** The scene that `KNOWN_LIMITATIONS` names on the RTX, with the numbers it records. */
export const KNOWN_FAILURE = {
  scene: "integrator/shading_offset",
  limitation: "rtx-shading-offset-rounding",
  pixels: 20,
  largestDifference: 15,
  /** What `oiiotool` printed for that difference. */
  maxError: 0.05882352590560913,
} as const;
const RECORDED = {
  failingPixels: KNOWN_FAILURE.pixels,
  largestDifference: KNOWN_FAILURE.largestDifference,
};
/** What the tests score by, so that they don't change with the entries of the release policy. */
export const KNOWN_LIMITATIONS: readonly KnownLimitation[] = [
  {
    id: "m1-metal-equal-depth",
    reason: "Some fragments are missing.",
    profile: HARDWARE_PROFILE.M1_METAL,
    suite: SCENE_MATRIX_SUITE,
    adapter: { vendor: "apple", architecture: "metal-3" },
  },
  {
    id: KNOWN_FAILURE.limitation,
    reason: "Two depths round apart.",
    profile: HARDWARE_PROFILE.PC_NVIDIA_VULKAN,
    suite: SCENE_MATRIX_SUITE,
    adapter: { vendor: "nvidia", architecture: "ampere" },
    scene: {
      test: KNOWN_FAILURE.scene,
      recorded: { reference: RECORDED, native: RECORDED },
    },
  },
];
/** The largest difference of a frame with pixels over the limit, and of one with none. */
const MAX_ERROR = { OVER_LIMIT: KNOWN_FAILURE.maxError, WITHIN_LIMIT: 2 / 255 } as const;

type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };
type Pixel = [number, number];
export type FixtureComparison = Mutable<Omit<Comparison, "largestDifference">> & {
  maxError: number | null;
};

export interface FixtureComparisons {
  reference: FixtureComparison;
  native: FixtureComparison | null;
}

export interface FixtureReference {
  passed: number;
  failed: number;
  verifyFailed: number;
  crashed: number;
  noOutput: number;
  passedTests: string[];
  failedTests: string[];
  verifyFailedTests: string[];
  crashedTests: string[];
  noOutputTests: string[];
}

export interface FixtureCategory {
  category: string;
  exitCode: number;
  wallMs: number;
  vsReference: FixtureReference;
  comparisons: Record<string, FixtureComparisons>;
  telemetry: Record<string, number>;
}

/** One output folder of `run-scenes.py`, before it is written. */
export interface FixtureFolder {
  browserVersion: string;
  /** Contents of each frame, by scene. */
  frames: Record<string, string>;
  telemetry: Record<string, unknown>[];
  /** What each launch printed, by its position in `telemetry`. */
  logs: Record<number, string>;
  summary: {
    blenderWasm: string;
    blenderSha256: string;
    adapter: { page: Record<string, unknown>; worker: Record<string, unknown> };
    batch: boolean;
    categories: FixtureCategory[];
  };
}

interface FixtureAttributedPixels {
  image: string;
  pixels: Pixel[];
}

export interface FixtureAttribution {
  schema: string;
  limitation: string;
  test: string;
  run: Mutable<SceneRun>;
  image: string;
  reference: FixtureAttributedPixels;
  native: FixtureAttributedPixels;
}

export interface FixtureMatrix {
  profile: HardwareProfile;
  /** One folder per category. */
  folders: Record<string, FixtureFolder>;
  attributions: FixtureAttribution[];
}

const ADAPTERS = {
  [HARDWARE_PROFILE.PC_NVIDIA_VULKAN]: {
    vendor: "nvidia",
    architecture: "ampere",
    description: "RTX 3060",
  },
  [HARDWARE_PROFILE.M1_METAL]: {
    vendor: "apple",
    architecture: "metal-3",
    description: "Apple M1",
  },
} as const;

export function digest(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

const digestScript = (name: string) => digest(readFileSync(join(SCENES_DIRECTORY, name)));
const HARNESS_DIGESTS = Object.fromEntries(HARNESS.map((name) => [name, digestScript(name)]));
const NATIVE_IMAGES = {
  [HARDWARE_PROFILE.PC_NVIDIA_VULKAN]: readNativeImages("nvidia/ampere"),
  [HARDWARE_PROFILE.M1_METAL]: readNativeImages("apple/metal-3"),
} as const;

/** Blender's full plan. Every scene is on at least one of the two lists. */
const PLAN = Object.keys(NATIVE_IMAGES[HARDWARE_PROFILE.M1_METAL]).map((category) => {
  const scenes = Object.values(NATIVE_IMAGES).flatMap((images) => Object.keys(images[category]!));
  const uniqueScenes = Array.from(new Set(scenes));
  uniqueScenes.sort();
  return { category, scenes: uniqueScenes };
});

export function sceneRun(profile: HardwareProfile): SceneRun {
  return {
    profile,
    wasmSha256: digest("public blender.wasm"),
    browser: { name: "chromium", version: "161.0.8219.4" },
    adapter: ADAPTERS[profile],
  };
}

/** One telemetry line in the script's own shape. */
export function invocation(
  category: string | null,
  blends: readonly string[],
): Record<string, unknown> {
  return {
    category,
    blends: blends.map((blend) => `${blend}.blend`),
    exitCode: 0,
    wallMs: 6288,
    webgpuErrors: 0,
    bindFailed: 0,
    drawDeclined: 0,
    pageErrorCount: 0,
    consoleErrorCount: 1,
    outputFiles: blends.map((blend) => `/run/opengl/tmp_${blend}0001.png`),
    crashed: false,
    timedOut: false,
  };
}

/** The first `count` pixels of an image 256 pixels wide. */
function firstPixels(count: number): Pixel[] {
  return Array.from({ length: count }, (_, index) => [index % 256, Math.floor(index / 256)]);
}

function comparison(
  image: string,
  passed: boolean,
  failingPixels: number,
  maxError: number | null = failingPixels > 0 ? MAX_ERROR.OVER_LIMIT : MAX_ERROR.WITHIN_LIMIT,
): FixtureComparison {
  const lines = firstPixels(failingPixels).map(([x, y]) => `${x} ${y}\n`);
  const failingPixelsSha256 = digest(lines.join(""));
  return {
    image,
    incomparable: null,
    passed,
    maxError,
    failingPixels,
    failingPixelsSha256,
  };
}

function adapterProof(profile: HardwareProfile): Record<string, unknown> {
  const { vendor, architecture } = ADAPTERS[profile];
  return {
    vendor,
    architecture,
    device: "",
    description: "",
    isFallbackAdapter: false,
    features: ["shader-f16"],
    limits: { maxTextureDimension2D: 16384 },
  };
}

function passingFolder(
  profile: HardwareProfile,
  category: string,
  scenes: readonly string[],
): FixtureFolder {
  const native = NATIVE_IMAGES[profile][category]!;
  const starts = scenes.flatMap((_, index) => (index % SCENES_PER_LAUNCH === 0 ? [index] : []));
  const telemetry = starts.flatMap((start) => [
    invocation(null, []),
    invocation(category, scenes.slice(start, start + SCENES_PER_LAUNCH)),
  ]);
  const compared = scenes.map((scene) => {
    const image = native[scene];
    const reference = comparison(digest(`reference ${category}/${scene}`), true, 0);
    return [scene, { reference, native: image ? comparison(image, true, 0) : null }] as const;
  });
  const entry: FixtureCategory = {
    category,
    exitCode: 0,
    wallMs: 13084,
    vsReference: {
      passed: scenes.length,
      failed: 0,
      verifyFailed: 0,
      crashed: 0,
      noOutput: 0,
      passedTests: Array.from(scenes),
      failedTests: [],
      verifyFailedTests: [],
      crashedTests: [],
      noOutputTests: [],
    },
    comparisons: Object.fromEntries(compared),
    telemetry: {
      invocations: telemetry.length,
      webgpuErrors: 0,
      bindFailed: 0,
      drawDeclined: 0,
      pageErrors: 0,
      timedOut: 0,
      crashed: 0,
    },
  };
  const { browser, wasmSha256 } = sceneRun(profile);
  return {
    browserVersion: browser.version,
    frames: Object.fromEntries(scenes.map((scene) => [scene, `frame ${category}/${scene}`])),
    telemetry,
    logs: {},
    summary: {
      blenderWasm: "/run/install/blender.wasm",
      blenderSha256: wasmSha256,
      adapter: { page: adapterProof(profile), worker: adapterProof(profile) },
      batch: true,
      categories: [entry],
    },
  };
}

/** All of Blender's planned scenes, each of which passes. */
export function passingMatrix(profile: HardwareProfile): FixtureMatrix {
  const folders = PLAN.map(({ category, scenes }) => [
    category,
    passingFolder(profile, category, scenes),
  ]);
  return { profile, folders: Object.fromEntries(folders), attributions: [] };
}

export const PLANNED_SCENES = PLAN.reduce((sum, { scenes }) => sum + scenes.length, 0);

function splitScene(scene: string): [category: string, test: string] {
  return scene.split("/") as [string, string];
}

export function categoryOf(matrix: FixtureMatrix, category: string): FixtureCategory {
  return matrix.folders[category]!.summary.categories[0]!;
}

export function comparisonsOf(matrix: FixtureMatrix, scene: string): FixtureComparisons {
  const [category, test] = splitScene(scene);
  return categoryOf(matrix, category).comparisons[test]!;
}

/** Move a passing scene to another reference outcome, as the script would have recorded it. */
function failReferenceTest(
  matrix: FixtureMatrix,
  scene: string,
  outcome: "verifyFailed" | "noOutput",
): void {
  const [category, test] = splitScene(scene);
  const entry = categoryOf(matrix, category);
  const report = entry.vsReference;
  report.passedTests = report.passedTests.filter((passed) => passed !== test);
  report.passed -= 1;
  report.failedTests.push(test);
  report.failed += 1;
  report[`${outcome}Tests`].push(test);
  report[outcome] += 1;
  entry.exitCode = 1;
}

/** The scene differs from Blender's reference by `pixels`. */
export function failReference(
  matrix: FixtureMatrix,
  scene: string,
  pixels: number,
  maxError?: number | null,
): void {
  failReferenceTest(matrix, scene, "verifyFailed");
  const sides = comparisonsOf(matrix, scene);
  sides.reference = comparison(sides.reference.image, false, pixels, maxError);
}

/** The scene differs from native Blender by `pixels`. */
export function failNative(
  matrix: FixtureMatrix,
  scene: string,
  pixels: number,
  maxError?: number | null,
): void {
  const sides = comparisonsOf(matrix, scene);
  sides.native = comparison(sides.native!.image, false, pixels, maxError);
}

/** Everything passes but the known failure, which differs as much as its entry records. */
export function knownFailureMatrix(profile: HardwareProfile): FixtureMatrix {
  const matrix = passingMatrix(profile);
  const { scene, pixels, maxError } = KNOWN_FAILURE;
  failReference(matrix, scene, pixels, maxError);
  failNative(matrix, scene, pixels, maxError);
  return matrix;
}

/** Let every scene that the release policy names on this GPU fail as it records. */
export function failAsPolicyRecords(matrix: FixtureMatrix): FixtureMatrix {
  const { knownLimitations = [] } = QUALIFICATION_POLICY_BY_FAMILY[FAMILY.BLENDER].hardware;
  for (const { profile, scene } of knownLimitations) {
    if (!scene || profile !== matrix.profile) continue;
    const { test, recorded, lostWork } = scene;
    const { reference, native } = recorded;
    const changeReference = reference.failingPixels > 0 ? failReference : tolerateReference;
    changeReference(matrix, test, reference.failingPixels, reference.largestDifference / 255);
    const changeNative = native.failingPixels > 0 ? failNative : tolerateNative;
    changeNative(matrix, test, native.failingPixels, native.largestDifference / 255);
    if (lostWork) loseWork(matrix, splitScene(test)[0], launchOf(matrix, test), lostWork);
  }
  return matrix;
}

function tolerateReference(matrix: FixtureMatrix, scene: string, pixels: number, maxError: number) {
  toleratePixels(comparisonsOf(matrix, scene).reference, pixels, maxError);
}

function tolerateNative(matrix: FixtureMatrix, scene: string, pixels: number, maxError: number) {
  toleratePixels(comparisonsOf(matrix, scene).native!, pixels, maxError);
}

/** The frame could not be compared with this image. */
export function refuseComparison(compared: FixtureComparison, incomparable: string): void {
  Object.assign(compared, comparison(compared.image, false, 0, null), { incomparable });
}

/** Position in the telemetry of the launch that ran the scene. */
export function launchOf(matrix: FixtureMatrix, scene: string): number {
  const [category, test] = splitScene(scene);
  return matrix.folders[category]!.telemetry.findIndex(({ blends }) =>
    (blends as string[]).includes(`${test}.blend`),
  );
}

/** One launch prints these messages, and the script counts them. */
export function loseWork(
  matrix: FixtureMatrix,
  category: string,
  launch: number,
  messages: readonly string[],
): void {
  const folder = matrix.folders[category]!;
  folder.telemetry[launch]!.drawDeclined = messages.length;
  categoryOf(matrix, category).telemetry.drawDeclined! += messages.length;
  folder.logs[launch] = ["Blender 5.1", ...messages, "Blender quit"].join("\n");
}

/** The comparison passes with this many pixels over the threshold. */
export function toleratePixels(
  compared: FixtureComparison,
  pixels: number,
  maxError?: number | null,
): void {
  Object.assign(compared, comparison(compared.image, true, pixels, maxError));
}

/** Blender ended cleanly but left no frame, so nothing was compared. */
export function loseFrame(matrix: FixtureMatrix, scene: string): void {
  const [category, test] = splitScene(scene);
  failReferenceTest(matrix, scene, "noOutput");
  delete categoryOf(matrix, category).comparisons[test];
  delete matrix.folders[category]!.frames[test];
  dropOutput(matrix, scene);
}

/** Remove a frame from the telemetry only. */
export function dropOutput(matrix: FixtureMatrix, scene: string): void {
  const [category, test] = splitScene(scene);
  for (const line of matrix.folders[category]!.telemetry) {
    const outputs = line.outputFiles as string[];
    line.outputFiles = outputs.filter((path) => !path.endsWith(`/tmp_${test}0001.png`));
  }
}

/** `LIMITED_SCENE` differs from both images, and every failing pixel is attributed. */
export function limitedMatrix(profile: HardwareProfile): FixtureMatrix {
  const matrix = passingMatrix(profile);
  const [category, test] = splitScene(LIMITED_SCENE);
  failReference(matrix, LIMITED_SCENE, LIMITED_PIXELS.reference);
  failNative(matrix, LIMITED_SCENE, LIMITED_PIXELS.native);
  const { reference, native } = comparisonsOf(matrix, LIMITED_SCENE);
  matrix.attributions.push({
    schema: SCENE_ATTRIBUTION_SCHEMA,
    limitation: "m1-metal-equal-depth",
    test: LIMITED_SCENE,
    run: structuredClone(sceneRun(profile)),
    image: digest(matrix.folders[category]!.frames[test]!),
    reference: { image: reference.image, pixels: firstPixels(LIMITED_PIXELS.reference) },
    native: { image: native!.image, pixels: firstPixels(LIMITED_PIXELS.native) },
  });
  return matrix;
}

export interface WrittenMatrix {
  readonly sceneFolders: readonly string[];
  readonly attributions: readonly string[];
}

function writeFolder(
  directory: string,
  category: string,
  folder: FixtureFolder,
  profile: HardwareProfile,
): string {
  const { vendor, architecture } = ADAPTERS[profile];
  const list = `native-images/${vendor}-${architecture}.json`;
  const frames = Object.entries(folder.frames).map(([scene, content]) => [
    `opengl/${category}/${scene}.png`,
    content,
  ]);
  const files: Record<string, string> = {
    ...Object.fromEntries(frames),
    "summary.json": JSON.stringify(folder.summary),
    "telemetry.jsonl": folder.telemetry.map((line) => `${JSON.stringify(line)}\n`).join(""),
  };
  const record = {
    category,
    gpu: `${vendor}/${architecture}`,
    browserVersion: folder.browserVersion,
    guestSha256: folder.summary.blenderSha256,
    resourcesSha256: digest("installed files"),
    waffleOsSha256: digest("Waffle OS"),
    oiiotoolVersion: "3.1.12.1",
    harness: { ...HARNESS_DIGESTS, [list]: digestScript(list) },
    results: Object.fromEntries(
      Object.entries(files).map(([path, content]) => [path, digest(content)]),
    ),
  };
  const output = join(directory, `scene-${category}`);
  mkdirSync(join(output, "opengl", category), { recursive: true });
  for (const [path, content] of Object.entries(files)) writeFileSync(join(output, path), content);
  for (const [launch, log] of Object.entries(folder.logs)) {
    const blends = folder.telemetry[Number(launch)]!.blends as string[];
    writeFileSync(join(output, `${launch}-${blends[0] ?? "gpu-info"}.log`), log);
  }
  writeFileSync(join(output, "complete.json"), JSON.stringify(record));
  return output;
}

/** Write the folders with matching records, and one evidence file per attribution. */
export function writeMatrix(parent: string, matrix: FixtureMatrix): WrittenMatrix {
  const directory = mkdtempSync(join(parent, "matrix-"));
  const sceneFolders = Object.entries(matrix.folders).map(([category, folder]) =>
    writeFolder(directory, category, folder, matrix.profile),
  );
  const attributions = matrix.attributions.map((attribution, index) => {
    const path = join(directory, `attribution-${index}.json`);
    writeFileSync(path, JSON.stringify(attribution));
    return path;
  });
  return { sceneFolders, attributions };
}

/** What a person hands to `emit`: a Blender receipt with no verdict and no scene suite. */
export function blenderReceiptInput(profile: HardwareProfile, sourceCommit: string) {
  const { wasmSha256, browser, adapter } = sceneRun(profile);
  return {
    schema: HARDWARE_RECEIPT_SCHEMA,
    family: FAMILY.BLENDER,
    profile,
    sourceCommit,
    program: "blender",
    wasmSha256,
    browser,
    adapter: { ...adapter, limits: { maxTextureDimension2D: 16384 } },
    gl: {
      version: "4.6",
      profile: "core",
      checks: Object.fromEntries(BLENDER_HARDWARE_GL_CHECKS.map((check) => [check, true])),
    },
    errors: { webgpu: 0, bindFailed: 0 },
    suites: BLENDER_HARDWARE_SUITES.filter((name) => name !== SCENE_MATRIX_SUITE).map((name) => ({
      name: name as string,
      planned: 10,
      passed: 10,
      failed: 0,
      skipped: [] as unknown[],
      knownFailures: [] as unknown[],
    })),
    benchmarks: { orbitFps: 58 },
  };
}

export function emitWritten(
  written: Partial<WrittenMatrix>,
  input: Readonly<Record<string, unknown>>,
) {
  return emitHardwareReceipt({
    input: JSON.stringify(input),
    label: "raw.json",
    ...written,
    glChecks: BLENDER_HARDWARE_GL_CHECKS,
    suites: BLENDER_HARDWARE_SUITES,
    knownLimitations: KNOWN_LIMITATIONS,
  });
}

/** Write the matrix, emit its receipt, and return what the scene suite and verdict came to. */
export function emitMatrix(directory: string, matrix: FixtureMatrix) {
  const input = blenderReceiptInput(matrix.profile, "1".repeat(40));
  const { receipt, failures } = emitWritten(writeMatrix(directory, matrix), input);
  const suite = receipt.suites.find(({ name }) => name === SCENE_MATRIX_SUITE)!;
  return { verdict: receipt.verdict, suite, failures };
}
