import assert from "node:assert/strict"
import {
  WEBGPU_ADAPTER_MODE,
  type WebGpuAdapterMode,
} from "../../webgpu-sdk/tests/chromium-webgpu-adapter.ts"
import type { GuestOutput } from "./browser-e2e-page.ts"

export const BLENDER_CAPS_SCHEMA = "wink-blender-caps/1"
export const BLENDER_CAPS_LINE_PREFIX = "WINK_BLENDER_CAPS "

/* Exit codes of wink_blender_caps.c. */
export const BLENDER_CAPS_EXIT = {
  STARTS: 0,
  PROBE_FAILED: 1,
  REFUSES: 3,
} as const

export const BLENDER_CHECK = {
  GL_VERSION: "gl_version",
  SSBO_BINDINGS: "ssbo_bindings",
  DRAW_PARAMETERS: "GL_ARB_shader_draw_parameters",
  CLIP_CONTROL: "GL_ARB_clip_control",
} as const

export type BlenderCheckId = (typeof BLENDER_CHECK)[keyof typeof BLENDER_CHECK]

export const CHECKS_CONTEXT_SOURCE = {
  GHOST: "ghost",
  HIGHEST_CORE: "highest-core",
} as const

const BLENDER_GL_FLOOR = 43
const SSBO_GL_VERSION = 43
const GL_NO_ERROR = 0
const GL_OUT_OF_MEMORY = 0x0505
const GL_BUFFER_ALIGNMENT = 16
/* gex_wgpu_resource_create refuses a larger GL buffer. */
const GL_BUFFER_MAX = 2 ** 30
/* WebGPU defaults before requesting raised adapter limits. */
const WEBGPU_DEFAULT_MAX_BUFFER_SIZE = 256 * 1024 * 1024
const WEBGPU_DEFAULT_MAX_STORAGE_BINDING = 128 * 1024 * 1024
const RGBA32F_TEXEL_BYTES = 16
const BUFFER_LIMIT = {
  STORAGE_BLOCK: "GL_MAX_SHADER_STORAGE_BLOCK_SIZE",
  TEXTURE_BUFFER: "GL_MAX_TEXTURE_BUFFER_SIZE",
} as const
/* The limit draw reads zeroes: red and blue come from the buffer, green is constant. */
const LIMIT_DRAW_PIXEL = [0, 255, 0, 255]
const SWIFTSHADER_CORE_VERSION = 32
const GL_VERSION_SCALE = 10
const GHOST_ATTEMPT_COUNT = 4
const WINK_STATUS_OK = "ok"

/* Measured on Chromium 159 SwiftShader: Wink offers core 3.2, so Blender's GHOST
 * loop creates no context. On the 3.2 context only the version check fails; every
 * WebGPU cap that feeds GL 3.3 to 4.3 is below what Mesa needs. */
const SWIFTSHADER_FAILING_CHECKS: readonly BlenderCheckId[] = [BLENDER_CHECK.GL_VERSION]
const SWIFTSHADER_LIMITING_CAPS: readonly string[] = [
  "dual-source-blending",
  "maxTextureDimension2D",
  "maxTextureArrayLayers",
  "maxComputeInvocationsPerWorkgroup",
]

interface SsboStage {
  readonly value: number
  readonly glError: number
}

export interface BlenderCapsCheck {
  readonly id: BlenderCheckId
  readonly pass: boolean
  readonly value?: number
  readonly required?: number
  readonly vertex?: SsboStage
  readonly fragment?: SsboStage
  readonly compute?: SsboStage
}

interface BufferLimitCheck {
  readonly limit: (typeof BUFFER_LIMIT)[keyof typeof BUFFER_LIMIT]
  readonly value: number
  readonly bytes: number
  readonly atMax: number
  readonly pastMax: number
}

export interface BlenderCapsReceipt {
  readonly schema: typeof BLENDER_CAPS_SCHEMA
  readonly blender: string
  readonly adapter: {
    readonly vendor: string
    readonly architecture: string
    readonly device: string
    readonly description: string
  }
  readonly limits: Readonly<Record<string, number>>
  readonly features: Readonly<Record<string, boolean>>
  readonly offered: { readonly core: number; readonly compat: number; readonly es: number }
  readonly floorCaps: readonly {
    readonly cap: string
    readonly value: number
    readonly required: number
    readonly gl: number
    readonly glRequirement: string
    readonly pass: boolean
  }[]
  readonly limitingCaps: readonly string[]
  readonly ghostContext: {
    readonly created: boolean
    readonly attempts: readonly { readonly request: string; readonly status: string }[]
  }
  readonly checksContext: {
    readonly source: (typeof CHECKS_CONTEXT_SOURCE)[keyof typeof CHECKS_CONTEXT_SOURCE]
    readonly version: string
    readonly vendor: string
    readonly renderer: string
    readonly glsl: string
  }
  readonly checks: readonly BlenderCapsCheck[]
  readonly bufferLimits: {
    readonly checks: readonly BufferLimitCheck[]
    readonly draw: {
      readonly ssbo: boolean
      readonly linked: boolean
      readonly glError: number
      readonly pixel: readonly number[]
    }
  }
  readonly blenderStarts: boolean
  readonly webgpuErrors: number
  readonly deviceLost: boolean
}

export function parseBlenderCapsReceipt(out: GuestOutput): BlenderCapsReceipt {
  const line = out.stdout.split("\n").find((entry) => entry.startsWith(BLENDER_CAPS_LINE_PREFIX))
  assert.ok(line, `Missing ${BLENDER_CAPS_LINE_PREFIX.trim()} line:\n${out.stdout}\n${out.stderr}`)
  const receipt = JSON.parse(line.slice(BLENDER_CAPS_LINE_PREFIX.length)) as BlenderCapsReceipt
  assert.equal(receipt.schema, BLENDER_CAPS_SCHEMA)
  return receipt
}

function failingChecks(receipt: BlenderCapsReceipt): BlenderCheckId[] {
  return receipt.checks.filter((check) => !check.pass).map((check) => check.id)
}

/* Every GL buffer maximum allocates, pads and binds; one unit more is refused. */
function assertBufferLimits(receipt: BlenderCapsReceipt): void {
  const bufferSize = receipt.limits.maxBufferSize
  const binding = receipt.limits.maxStorageBufferBindingSize
  assert.ok(
    bufferSize !== undefined && bufferSize > WEBGPU_DEFAULT_MAX_BUFFER_SIZE,
    `maxBufferSize ${bufferSize} must exceed WebGPU's 256 MiB default`,
  )
  assert.ok(
    binding !== undefined &&
      binding > WEBGPU_DEFAULT_MAX_STORAGE_BINDING &&
      binding <= GL_BUFFER_MAX &&
      binding % GL_BUFFER_ALIGNMENT === 0,
    `binding ${binding}`,
  )
  const { checks, draw } = receipt.bufferLimits
  const expectPastMax =
    binding === GL_BUFFER_MAX || binding >= bufferSize ? GL_OUT_OF_MEMORY : GL_NO_ERROR
  assert.deepEqual(
    checks.map((check) => [check.limit, check.bytes, check.atMax, check.pastMax]),
    [
      [BUFFER_LIMIT.STORAGE_BLOCK, binding, GL_NO_ERROR, expectPastMax],
      [BUFFER_LIMIT.TEXTURE_BUFFER, binding, GL_NO_ERROR, expectPastMax],
    ],
  )
  assert.equal(checks[1]?.value, binding / RGBA32F_TEXEL_BYTES)
  assert.deepEqual(draw, {
    ssbo: receipt.offered.core >= SSBO_GL_VERSION,
    linked: true,
    glError: GL_NO_ERROR,
    pixel: LIMIT_DRAW_PIXEL,
  })
}

function assertHonestVersion(receipt: BlenderCapsReceipt): void {
  const checkVersion = receipt.checks.find((check) => check.id === BLENDER_CHECK.GL_VERSION)
  assert.ok(checkVersion, "Missing gl_version check")
  const major = Math.floor(receipt.offered.core / GL_VERSION_SCALE)
  const minor = receipt.offered.core % GL_VERSION_SCALE
  assert.ok(
    receipt.checksContext.version.startsWith(`${major}.${minor} (Core Profile)`),
    `GL_VERSION ${receipt.checksContext.version} must match the offered core ${receipt.offered.core}`,
  )
  assert.equal(checkVersion.value, receipt.offered.core)
  const limits = receipt.limits
  assert.ok(limits.maxBufferSize && limits.maxStorageBufferBindingSize)
  assert.ok(limits.maxUniformBufferBindingSize)
  assert.ok(limits.maxStorageBufferBindingSize <= limits.maxBufferSize)
  assert.equal(limits.GL_MAX_SHADER_STORAGE_BLOCK_SIZE, limits.maxStorageBufferBindingSize)
  assert.equal(limits.GL_MAX_UNIFORM_BLOCK_SIZE, limits.maxUniformBufferBindingSize)
  assertBufferLimits(receipt)
  assert.equal(receipt.webgpuErrors, 0)
  assert.equal(receipt.deviceLost, false)
}

function assertHardwareStarts(out: GuestOutput, receipt: BlenderCapsReceipt): void {
  assert.ok(
    receipt.offered.core >= BLENDER_GL_FLOOR,
    `Hardware adapter offers core ${receipt.offered.core}, below Blender's ${BLENDER_GL_FLOOR}; limiting caps: ${receipt.limitingCaps.join(", ")}`,
  )
  assert.deepEqual(receipt.limitingCaps, [])
  assert.equal(receipt.ghostContext.created, true)
  assert.equal(receipt.checksContext.source, CHECKS_CONTEXT_SOURCE.GHOST)
  assert.deepEqual(failingChecks(receipt), [], `Blender checks failed:\n${out.stdout}`)
  assert.equal(receipt.blenderStarts, true)
  assert.equal(out.exitCode, BLENDER_CAPS_EXIT.STARTS, out.stderr)
}

function assertSwiftShaderRefuses(out: GuestOutput, receipt: BlenderCapsReceipt): void {
  assert.equal(receipt.offered.core, SWIFTSHADER_CORE_VERSION)
  assert.deepEqual(receipt.limitingCaps, SWIFTSHADER_LIMITING_CAPS)
  assert.equal(receipt.ghostContext.created, false)
  assert.equal(receipt.ghostContext.attempts.length, GHOST_ATTEMPT_COUNT)
  for (const attempt of receipt.ghostContext.attempts) {
    assert.notEqual(attempt.status, WINK_STATUS_OK, `${attempt.request} must be refused`)
  }
  assert.equal(receipt.checksContext.source, CHECKS_CONTEXT_SOURCE.HIGHEST_CORE)
  assert.deepEqual(failingChecks(receipt), SWIFTSHADER_FAILING_CHECKS)
  assert.equal(receipt.blenderStarts, false)
  assert.equal(out.exitCode, BLENDER_CAPS_EXIT.REFUSES, out.stderr)
}

export function assertBlenderCaps(
  mode: WebGpuAdapterMode,
  out: GuestOutput,
  receipt: BlenderCapsReceipt,
): void {
  assertHonestVersion(receipt)
  if (mode === WEBGPU_ADAPTER_MODE.HARDWARE) {
    assertHardwareStarts(out, receipt)
    return
  }
  assertSwiftShaderRefuses(out, receipt)
}
