import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { FAMILY } from "../tools/release-schema.ts"
import { HARDWARE_RECEIPT_SCHEMA } from "./hardware-qualification-receipt.ts"
import {
  BLENDER_HARDWARE_GL_CHECKS,
  BLENDER_HARDWARE_SUITES,
  HARDWARE_PROFILE,
  QUALIFICATION_POLICY_BY_FAMILY,
  SCENE_MATRIX_SUITE,
  type HardwareProfile,
  type HardwareRequirement,
} from "./qualification-policy.ts"
import { SCENE_MATRIX_SCHEMA, type SceneRun, type SkippedTest } from "./scene-matrix.ts"

/** Excluded from native comparison by the fixture inventory. */
export const EXCLUDED_SCENE = "integrator/volume_ray"
export const LIMITED_SCENE = "hair/curls"
export const LIMITED_PIXELS = 72

type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] }
export type FixtureComparison = { image: string; passed: boolean; failingPixels: number }

export interface FixtureResult {
  scene: string
  sceneSha256: string
  image: string | null
  reference: FixtureComparison | null
  native: FixtureComparison | null
}

export interface FixtureAttribution {
  run: Mutable<SceneRun>
  sceneSha256: string
  skip: Mutable<SkippedTest>
}

export interface FixtureMatrix {
  schema: string
  run: SceneRun
  inventory: Record<string, { waffle: string[]; native: string[] }>
  /** Lines of each telemetry.jsonl by directory. `writeMatrix` turns them into pinned files. */
  telemetry: Record<string, Record<string, unknown>[]>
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

function sceneRun(profile: HardwareProfile): SceneRun {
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
  const passing = (kind: string) => ({
    image: digest(`${kind} ${scene}`),
    passed: true,
    failingPixels: 0,
  })
  return {
    scene,
    sceneSha256: digest(`${scene}.blend`),
    image: digest(`frame ${scene}`),
    reference: passing("reference"),
    native: scene === EXCLUDED_SCENE ? null : passing("native"),
  }
}

/** Four planned scenes that all pass, after a GPU probe that names no scene. */
export function passingMatrix(profile: HardwareProfile): FixtureMatrix {
  return {
    schema: SCENE_MATRIX_SCHEMA,
    run: sceneRun(profile),
    inventory: {
      hair: { waffle: ["curls", "strands"], native: ["curls", "strands"] },
      integrator: { waffle: ["backface", "volume_ray"], native: ["backface"] },
    },
    telemetry: {
      matrix: [
        invocation(null, []),
        invocation("hair", ["curls", "strands"]),
        invocation("integrator", ["backface", "volume_ray"]),
      ],
    },
    results: ["hair/curls", "hair/strands", "integrator/backface", EXCLUDED_SCENE].map(result),
    attributions: [],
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

/** Write each telemetry.jsonl with the summary.json the harness leaves beside it. */
function writeTelemetry(directory: string, name: string, lines: readonly object[]) {
  const file = `${name}/telemetry.jsonl`
  const text = lines.map((line) => `${JSON.stringify(line)}\n`).join("")
  const categories = [{ category: "hair", telemetry: { invocations: lines.length, timedOut: 0 } }]
  mkdirSync(join(directory, name), { recursive: true })
  writeFileSync(join(directory, file), text)
  writeFileSync(join(directory, name, "summary.json"), JSON.stringify({ batch: true, categories }))
  return { file, sha256: digest(text) }
}

/** Write the matrix document and its telemetry, and return the document's path. */
export function writeMatrix(directory: string, matrix: FixtureMatrix): string {
  const path = join(directory, "matrix.json")
  const telemetry = Object.entries(matrix.telemetry).map(([name, lines]) =>
    writeTelemetry(directory, name, lines),
  )
  writeFileSync(path, JSON.stringify({ ...matrix, telemetry }))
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
  const limited = resultOf(matrix, LIMITED_SCENE)
  const native = { ...limited.native!, passed: false, failingPixels: LIMITED_PIXELS }
  limited.native = native
  const file = "captures/hair-curls.tar"
  mkdirSync(dirname(join(directory, file)), { recursive: true })
  writeFileSync(join(directory, file), "capture")
  matrix.attributions.push({
    run: structuredClone(matrix.run),
    sceneSha256: limited.sceneSha256,
    skip: {
      test: LIMITED_SCENE,
      limitation: "m1-metal-equal-depth",
      image: limited.image!,
      native: { ...native, attributedPixels: LIMITED_PIXELS },
      reference: { ...limited.reference!, attributedPixels: 0 },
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
