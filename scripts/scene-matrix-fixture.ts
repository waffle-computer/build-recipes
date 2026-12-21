import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { FAMILY } from "../tools/release-schema.ts"
import { emitHardwareReceipt, HARDWARE_RECEIPT_SCHEMA } from "./hardware-qualification-receipt.ts"
import {
  BLENDER_HARDWARE_GL_CHECKS,
  BLENDER_HARDWARE_SUITES,
  HARDWARE_PROFILE,
  QUALIFICATION_POLICY_BY_FAMILY,
  SCENE_MATRIX_SUITE,
  type HardwareProfile,
  type HardwareRequirement,
} from "./qualification-policy.ts"
import { REFERENCE_OUTCOME } from "./scene-harness.ts"
import { SCENE_MATRIX_SCHEMA, type SceneRun, type SkippedTest } from "./scene-matrix.ts"

/** Excluded from native comparison by the fixture inventory. */
export const EXCLUDED_SCENE = "integrator/volume_ray"
export const LIMITED_SCENE = "hair/curls"
export const LIMITED_PIXELS = 72

type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] }
type FixtureComparison = { image: string; failingPixels: number }

export interface FixtureResult {
  scene: string
  sceneSha256: string
  image: string
  reference: FixtureComparison
  native: FixtureComparison | null
}

export interface FixtureReference {
  passed: number
  failed: number
  verifyFailed: number
  crashed: number
  noOutput: number
  passedTests: string[]
  failedTests: string[]
  verifyFailedTests: string[]
  crashedTests: string[]
  noOutputTests: string[]
}

export interface FixtureNativeFailure {
  test: string
  maxError: number
  overThreshold: string | null
}

export interface FixtureCategory {
  category: string
  exitCode: number
  wallMs: number
  vsReference: FixtureReference
  vsNative526: {
    compared: number
    passed: number
    failed: number
    missingNative: number
    failedTests: FixtureNativeFailure[]
  }
  telemetry: Record<string, number>
}

/** The harness's two files for one output directory, before they are written. */
export interface FixtureOutput {
  telemetry: Record<string, unknown>[]
  summary: {
    blenderWasm: string
    blenderSha256: string
    adapter: { page: Record<string, unknown>; worker: Record<string, unknown> }
    batch: boolean
    categories: FixtureCategory[]
  }
}

export interface FixtureAttribution {
  run: Mutable<SceneRun>
  sceneSha256: string
  skip: Mutable<SkippedTest>
}

export interface FixtureMatrix {
  schema: string
  run: Pick<SceneRun, "profile" | "browser">
  inventory: Record<string, { waffle: string[]; native: string[] }>
  /** Harness output by directory. `writeMatrix` turns it into pinned files. */
  harness: Record<string, FixtureOutput>
  results: FixtureResult[]
  attributions: FixtureAttribution[]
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
} as const

export function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

export function sceneRun(profile: HardwareProfile): SceneRun {
  return {
    profile,
    wasmSha256: digest("public blender.wasm"),
    browser: { name: "chromium", version: "161.0.8219.4" },
    adapter: ADAPTERS[profile],
  }
}

/** One telemetry line in the harness's own shape. */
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
  }
}

function result(scene: string): FixtureResult {
  const baseline = (kind: string) => ({ image: digest(`${kind} ${scene}`), failingPixels: 0 })
  return {
    scene,
    sceneSha256: digest(`${scene}.blend`),
    image: digest(`frame ${scene}`),
    reference: baseline("reference"),
    native: scene === EXCLUDED_SCENE ? null : baseline("native"),
  }
}

function adapterProof(profile: HardwareProfile): Record<string, unknown> {
  const { vendor, architecture } = ADAPTERS[profile]
  return {
    vendor,
    architecture,
    device: "",
    description: "",
    isFallbackAdapter: false,
    features: ["shader-f16"],
    limits: { maxTextureDimension2D: 16384 },
  }
}

/** One summary category in the harness's own shape, in which every test passed. */
function passingCategory(
  category: string,
  tests: readonly string[],
  nativeCount: number,
  invocations: number,
): FixtureCategory {
  return {
    category,
    exitCode: 0,
    wallMs: 13084,
    vsReference: {
      passed: tests.length,
      failed: 0,
      verifyFailed: 0,
      crashed: 0,
      noOutput: 0,
      passedTests: Array.from(tests),
      failedTests: [],
      verifyFailedTests: [],
      crashedTests: [],
      noOutputTests: [],
    },
    vsNative526: {
      compared: nativeCount,
      passed: nativeCount,
      failed: 0,
      missingNative: tests.length - nativeCount,
      failedTests: [],
    },
    telemetry: {
      invocations,
      webgpuErrors: 0,
      bindFailed: 0,
      drawDeclined: 0,
      pageErrors: 0,
      timedOut: 0,
      crashed: 0,
    },
  }
}

export function harnessOutput(
  profile: HardwareProfile,
  telemetry: Record<string, unknown>[],
  categories: FixtureCategory[],
): FixtureOutput {
  const page = adapterProof(profile)
  return {
    telemetry,
    summary: {
      blenderWasm: "/run/install/blender.wasm",
      blenderSha256: sceneRun(profile).wasmSha256,
      adapter: { page, worker: structuredClone(page) },
      batch: true,
      categories,
    },
  }
}

/** Four planned scenes that all pass, after a GPU probe that names no scene. */
export function passingMatrix(profile: HardwareProfile): FixtureMatrix {
  const { browser } = sceneRun(profile)
  const telemetry = [
    invocation(null, []),
    invocation("hair", ["curls", "strands"]),
    invocation("integrator", ["backface", "volume_ray"]),
  ]
  const categories = [
    passingCategory("hair", ["curls", "strands"], 2, 2),
    passingCategory("integrator", ["backface", "volume_ray"], 1, 1),
  ]
  return {
    schema: SCENE_MATRIX_SCHEMA,
    run: { profile, browser },
    inventory: {
      hair: { waffle: ["curls", "strands"], native: ["curls", "strands"] },
      integrator: { waffle: ["backface", "volume_ray"], native: ["backface"] },
    },
    harness: { matrix: harnessOutput(profile, telemetry, categories) },
    results: ["hair/curls", "hair/strands", "integrator/backface", EXCLUDED_SCENE].map(result),
    attributions: [],
  }
}

/** The summary entry for a category, by default the one that ran `LIMITED_SCENE`. */
export function categoryOf(matrix: FixtureMatrix, category = "hair"): FixtureCategory {
  const entries = Object.values(matrix.harness).flatMap(({ summary }) => summary.categories)
  const found = entries.find((entry) => entry.category === category)
  if (!found) throw new Error(`Fixture has no category ${category}`)
  return found
}

/** Move a passing scene to another reference outcome, as the harness would have recorded it. */
function failReferenceTest(
  matrix: FixtureMatrix,
  scene: string,
  outcome: "verifyFailed" | "noOutput",
): void {
  const [category, test] = scene.split("/") as [string, string]
  const entry = categoryOf(matrix, category)
  const report = entry.vsReference
  report.passedTests = report.passedTests.filter((passed) => passed !== test)
  report.passed -= 1
  report.failedTests.push(test)
  report.failed += 1
  report[`${outcome}Tests`].push(test)
  report[outcome] += 1
  entry.exitCode = 1
}

/** The scene differs from Blender's reference by `pixels`, in the harness and in the results. */
export function failReference(matrix: FixtureMatrix, scene: string, pixels: number): void {
  failReferenceTest(matrix, scene, REFERENCE_OUTCOME.VERIFY_FAILED)
  resultOf(matrix, scene).reference.failingPixels = pixels
}

/** The scene differs from native Blender by `pixels`, in the harness and in the results. */
export function failNative(matrix: FixtureMatrix, scene: string, pixels: number): void {
  const [category, test] = scene.split("/") as [string, string]
  const report = categoryOf(matrix, category).vsNative526
  report.passed -= 1
  report.failed += 1
  const overThreshold = `${pixels} pixels (0.44%) over 0.015686275`
  report.failedTests.push({ test, maxError: 0.25, overThreshold })
  resultOf(matrix, scene).native!.failingPixels = pixels
}

/** The harness ran the scene cleanly but found no frame, so nothing was compared. */
export function loseFrame(matrix: FixtureMatrix, scene: string): void {
  const [category, test] = scene.split("/") as [string, string]
  failReferenceTest(matrix, scene, REFERENCE_OUTCOME.NO_OUTPUT)
  const native = categoryOf(matrix, category).vsNative526
  native.compared -= 1
  native.passed -= 1
  dropOutput(matrix, test)
  matrix.results = matrix.results.filter((entry) => entry.scene !== scene)
}

/** Remove a frame from the telemetry only. */
export function dropOutput(matrix: FixtureMatrix, test: string): void {
  for (const line of Object.values(matrix.harness).flatMap(({ telemetry }) => telemetry)) {
    const outputs = line.outputFiles as string[]
    line.outputFiles = outputs.filter((path) => !path.endsWith(`/tmp_${test}0001.png`))
  }
}

const FIXTURE_PLAN_SHA256 = "bbae614aba3fa7683a324d0757173870817ee980a5e9660c3eb3e196eed1b7e8"

/** Blender's real hardware policy, pinned to the fixture's four planned scenes. */
export const FIXTURE_POLICY: HardwareRequirement = {
  ...QUALIFICATION_POLICY_BY_FAMILY[FAMILY.BLENDER].hardware,
  sceneInventorySha256: {
    [HARDWARE_PROFILE.PC_NVIDIA_VULKAN]: FIXTURE_PLAN_SHA256,
    [HARDWARE_PROFILE.M1_METAL]: FIXTURE_PLAN_SHA256,
  },
}

function writeOutput(directory: string, name: string, output: FixtureOutput) {
  const telemetry = output.telemetry.map((line) => `${JSON.stringify(line)}\n`).join("")
  const summary = JSON.stringify(output.summary)
  mkdirSync(join(directory, name), { recursive: true })
  writeFileSync(join(directory, name, "telemetry.jsonl"), telemetry)
  writeFileSync(join(directory, name, "summary.json"), summary)
  return { directory: name, telemetrySha256: digest(telemetry), summarySha256: digest(summary) }
}

/** Write the matrix document and its harness output, and return the document's path. */
export function writeMatrix(directory: string, matrix: FixtureMatrix): string {
  const path = join(directory, "matrix.json")
  const harness = Object.entries(matrix.harness).map(([name, output]) =>
    writeOutput(directory, name, output),
  )
  writeFileSync(path, JSON.stringify({ ...matrix, harness }))
  return path
}

export function resultOf(matrix: FixtureMatrix, scene: string): FixtureResult {
  const found = matrix.results.find((entry) => entry.scene === scene)
  if (!found) throw new Error(`Fixture has no scene ${scene}`)
  return found
}

/** `LIMITED_SCENE` passes against the reference, differs from native, and is fully attributed. */
export function limitedMatrix(directory: string, profile: HardwareProfile): FixtureMatrix {
  const matrix = passingMatrix(profile)
  failNative(matrix, LIMITED_SCENE, LIMITED_PIXELS)
  const limited = resultOf(matrix, LIMITED_SCENE)
  const file = "captures/hair-curls.tar"
  mkdirSync(dirname(join(directory, file)), { recursive: true })
  writeFileSync(join(directory, file), "capture")
  matrix.attributions.push({
    run: structuredClone(sceneRun(profile)),
    sceneSha256: limited.sceneSha256,
    skip: {
      test: LIMITED_SCENE,
      limitation: "m1-metal-equal-depth",
      image: limited.image,
      native: { ...limited.native!, passed: false, attributedPixels: LIMITED_PIXELS },
      reference: { ...limited.reference, passed: true, attributedPixels: 0 },
      evidence: { file, sha256: digest("capture") },
    },
  })
  return matrix
}

/** What a person hands to `emit`: a Blender receipt with no verdict and no scene suite. */
export function blenderReceiptInput(profile: HardwareProfile, sourceCommit: string) {
  const { wasmSha256, browser, adapter } = sceneRun(profile)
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
    })),
    benchmarks: { orbitFps: 58 },
  }
}

/** Emit a receipt from a written matrix document under the four-scene policy. */
export function emitWritten(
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

/** Write the matrix, emit its receipt, and return what the scene suite and verdict came to. */
export function emitMatrix(directory: string, matrix: FixtureMatrix) {
  const input = blenderReceiptInput(matrix.run.profile as HardwareProfile, "1".repeat(40))
  const { receipt, failures } = emitWritten(writeMatrix(directory, matrix), input)
  const suite = receipt.suites.find(({ name }) => name === SCENE_MATRIX_SUITE)!
  return { verdict: receipt.verdict, suite, failures }
}
