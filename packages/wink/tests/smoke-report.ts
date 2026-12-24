import assert from "node:assert/strict"

export const SMOKE_PASS_LABEL = {
  NATIVE: "native compression",
  CPU_DECODED: "cpu-decoded compression",
} as const

export const PASS_PLACEHOLDER = "<pass>"

/** The devices `run_all` in wink_smoke.c opens, in this order: one per pass, then one per limit test. */
export const SMOKE_DEVICES: readonly string[] = [
  SMOKE_PASS_LABEL.NATIVE,
  SMOKE_PASS_LABEL.CPU_DECODED,
  "no pipeline kept",
  "one pipeline kept",
  "dispatches with few handles",
  "dispatches after a refusal",
  "shared layout after a refusal",
  "conversions without handles",
  "stores with few handles",
  "two dispatch pipelines kept",
  "two transform feedback pipelines kept",
]
const CPU_DECODED_DEVICE = SMOKE_DEVICES.indexOf(SMOKE_PASS_LABEL.CPU_DECODED)

const DEVICE_LINE_PREFIX = "wink-gl: debug: WebGPU device: "
const FEATURE_LINE_PREFIX = "wink-gl: debug: optional features "
/** Printed between the last pass and the first limit test, where the smoke program tries out bad limits. */
const PIPELINE_LIMIT_LINE_PREFIX = "wink-gl: warning: GEX_WGPU_KEPT_COMPUTE="

/** How a line says that a case did not run. */
const SKIP_LINE = /\bskipped\b|: unavailable$|: no storage blocks$/

export const EXPECTED_PER_PASS_FAILURES: readonly string[] = [
  "FAIL versions too low",
  "FAIL RG16 read framebuffer, signed=1",
  "FAIL RG16 preferred read pair, signed=1: 0/0",
  "FAIL RG16 read values, signed=1: 0/0",
  "FAIL RG16 read GL error, signed=1",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL core: link: error: linking with uncompiled/unspecialized shadererror: linking with uncompiled/unspecialized shader",
  "FAIL core: draw read 64,128,191,255",
  "FAIL core: GL error 0x502",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL vertex input types: link: error: linking with uncompiled/unspecialized shadererror: linking with uncompiled/unspecialized shader",
  "FAIL vertex type 0x1406: read 0,0,255,255",
  "FAIL vertex type 0x1406: context failed",
  "FAIL vertex type 0x1404: read 0,0,255,255",
  "FAIL vertex type 0x1405: read 0,0,255,255",
  "FAIL vertex type 0x1402: read 0,0,255,255",
  "FAIL vertex type 0x1403: read 0,0,255,255",
  "FAIL vertex type 0x1406: read 0,0,255,255",
  "FAIL snorm 0x8f94: framebuffer 0x8cdd",
  "FAIL snorm 0x8f95: framebuffer 0x8cdd",
  "FAIL snorm 0x8f96: framebuffer 0x8cdd",
  "FAIL snorm 0x8f97: framebuffer 0x8cdd",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL norm16 filtering: link: error: linking with uncompiled/unspecialized shadererror: linking with uncompiled/unspecialized shader",
  "FAIL unorm16 linear filtering: read 0,0,255,255",
  "FAIL snorm16 linear filtering: read 0,0,255,255",
  "FAIL norm16 filtering: context failed",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL raw shadow depth: link: error: linking with uncompiled/unspecialized shadererror: linking with uncompiled/unspecialized shader",
  "FAIL raw shadow depth: read 0,0,0,255",
  "FAIL raw shadow depth: context failed",
  "FAIL shader:",
  "FAIL buffer read compute program linked",
  "FAIL GPU-written buffer read 0: 3",
  "FAIL GPU-written buffer read 1: 11",
  "FAIL GPU-written buffer read 2: 29",
  "FAIL GPU-written buffer read 3: 47",
  "FAIL GPU-copied persistent read 0: 3",
  "FAIL GPU-copied persistent read 1: 11",
  "FAIL GPU-copied persistent read 2: 29",
  "FAIL GPU-copied persistent read 3: 47",
  "FAIL persistent CPU write preserved GPU data: 123, 47",
  "FAIL buffer reads: context failed",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL compat: link: error: linking with uncompiled/unspecialized shadererror: linking with uncompiled/unspecialized shader",
  "FAIL compat: draw read 64,128,191,255",
  "FAIL compat: GL error 0x502",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL <pass>: link: error: linking with uncompiled/unspecialized shadererror: linking with uncompiled/unspecialized shader",
  "FAIL <pass> client TexImage2D read 213,0,0, want 255,0,0",
  "FAIL <pass> client TexSubImage2D read 213,0,0, want 0,255,0",
  "FAIL <pass> client textures: GL error 0x502",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL shader: 0:1(10): error: GLSL 3.30 is not supported. Supported versions are: 1.10, 1.20, 1.30, 1.40, 1.50, 1.00 ES, and 3.00 ES",
  "FAIL <pass>: link: error: linking with uncompiled/unspecialized shadererror: linking with uncompiled/unspecialized shader",
  "FAIL <pass>: RGB8 target blended by GL_DST_ALPHA read 0,0,0, want 255,128,64",
  "FAIL <pass>: RGB8 target blended by GL_ONE_MINUS_DST_ALPHA read 0,0,0, want 255,128,64",
  "FAIL <pass>: alpha-less targets: GL error 0x502",
]

export const EXPECTED_PER_PASS_SKIPS: readonly string[] = [
  "<pass>: depth split skipped (no primitive-index or float32-blendable)",
  "coherent framebuffer fetch: unavailable",
  "norm16 attachments skipped (GL 4.3 needed)",
  "flat varyings skipped (GL 3.3 needed)",
  "flat indices stored by a shader: skipped (GL 4.3 needed)",
  "shader barriers skipped (GL 4.3 needed)",
  "broadcast color skipped (GL 4.3 needed)",
  "<pass>: multidraw quads skipped (compat 3.2)",
  "<pass>: vertex offsets skipped (core 3.2)",
  "<pass>: indexed indirect skipped (core 3.2)",
  "skipped, needs OpenGL 4.4 and this is 3.2: every partial store check",
]

/** From the limit tests, which run after both passes and have no header of their own. */
export const EXPECTED_SKIPS_AFTER_PASSES: readonly string[] = [
  "a dispatch with few handles: skipped, it needs GL 43",
  "a refused set: skipped, it needs GL 43",
  "a conversion without handles: skipped, it needs GL 43",
  "an image store with few handles: skipped, it needs GL 43",
  "pipelines past the limit: dispatch skipped, it needs GL 43",
]

export interface ParsedSmokePass {
  readonly label: string
  readonly normalizedFailures: readonly string[]
  readonly normalizedSkips: readonly string[]
}

interface OptionalFeatures {
  readonly bc: number
  readonly astc: number
  readonly etc2: number
}

/** What one device logged, up to the next one. */
interface DeviceLog {
  readonly features: OptionalFeatures[]
  triesPipelineLimits: boolean
}

function parseSmokePassChunk(chunk: string, label: string): ParsedSmokePass {
  const normalizedFailures: string[] = []
  const normalizedSkips: string[] = []
  for (const rawLine of chunk.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const normalized = line.replaceAll(label, PASS_PLACEHOLDER)
    if (normalized.startsWith("FAIL ")) {
      normalizedFailures.push(normalized)
      continue
    }
    if (SKIP_LINE.test(normalized)) {
      normalizedSkips.push(normalized)
    }
  }
  return { label, normalizedFailures, normalizedSkips }
}

export function parseSmokePasses(stdout: string): {
  readonly nativePass: ParsedSmokePass
  readonly cpuDecodedPass: ParsedSmokePass
} {
  const nativeHeader = `-- ${SMOKE_PASS_LABEL.NATIVE}`
  const cpuHeader = `-- ${SMOKE_PASS_LABEL.CPU_DECODED}`
  const nativeStart = stdout.indexOf(nativeHeader)
  const cpuStart = stdout.indexOf(cpuHeader)
  assert.ok(nativeStart >= 0, `Missing "${nativeHeader}" pass header in wink_smoke stdout`)
  assert.ok(
    cpuStart > nativeStart,
    `Missing "${cpuHeader}" pass header after "${nativeHeader}" in wink_smoke stdout`,
  )
  const summaryIndex = stdout.indexOf("WAFFLE_SMOKE_SUMMARY", cpuStart)
  const cpuEnd = summaryIndex > cpuStart ? summaryIndex : stdout.length

  const nativeChunk = stdout.slice(nativeStart + nativeHeader.length, cpuStart)
  const cpuChunk = stdout.slice(cpuStart + cpuHeader.length, cpuEnd)
  return {
    nativePass: parseSmokePassChunk(nativeChunk, SMOKE_PASS_LABEL.NATIVE),
    cpuDecodedPass: parseSmokePassChunk(cpuChunk, SMOKE_PASS_LABEL.CPU_DECODED),
  }
}

function parseFeatureLine(line: string): OptionalFeatures {
  const pairs = new Map<string, number>()
  for (const token of line.split(/\s+/)) {
    const eq = token.indexOf("=")
    if (eq <= 0) continue
    const key = token.slice(0, eq)
    const value = Number(token.slice(eq + 1))
    if (!Number.isNaN(value)) pairs.set(key, value)
  }
  const bc = pairs.get("bc")
  const astc = pairs.get("astc")
  const etc2 = pairs.get("etc2")
  assert.ok(
    bc !== undefined && astc !== undefined && etc2 !== undefined,
    `Malformed optional features line: ${line}`,
  )
  return { bc, astc, etc2 }
}

function parseDeviceLogs(stderr: string): readonly DeviceLog[] {
  const devices: DeviceLog[] = []
  for (const rawLine of stderr.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith(DEVICE_LINE_PREFIX)) {
      devices.push({ features: [], triesPipelineLimits: false })
      continue
    }
    const device = devices.at(-1)
    if (line.startsWith(FEATURE_LINE_PREFIX)) {
      assert.ok(device, "An optional features line comes before the first device")
      device.features.push(parseFeatureLine(line.slice(FEATURE_LINE_PREFIX.length)))
    }
    if (line.startsWith(PIPELINE_LIMIT_LINE_PREFIX) && device) device.triesPipelineLimits = true
  }
  return devices
}

export function assertSmokePassesAndFeatureChange(stdout: string, stderr: string): void {
  const { nativePass, cpuDecodedPass } = parseSmokePasses(stdout)
  assert.deepEqual(
    nativePass.normalizedFailures,
    EXPECTED_PER_PASS_FAILURES,
    "Pass 1 (native compression) normalized failure identities diverged from SwiftShader baseline",
  )
  assert.deepEqual(
    cpuDecodedPass.normalizedFailures,
    EXPECTED_PER_PASS_FAILURES,
    "Pass 2 (cpu-decoded compression) normalized failure identities diverged from SwiftShader baseline",
  )
  assert.deepEqual(
    nativePass.normalizedSkips,
    EXPECTED_PER_PASS_SKIPS,
    "Pass 1 (native compression) normalized skip identities diverged",
  )
  const passSkips = EXPECTED_PER_PASS_SKIPS.length
  assert.deepEqual(
    cpuDecodedPass.normalizedSkips.slice(0, passSkips),
    EXPECTED_PER_PASS_SKIPS,
    "Pass 2 (cpu-decoded compression) normalized skip identities diverged",
  )
  assert.deepEqual(
    cpuDecodedPass.normalizedSkips.slice(passSkips),
    EXPECTED_SKIPS_AFTER_PASSES,
    "Skip identities of the limit tests after the passes diverged",
  )

  const nativeFeatures = assertDeviceSequence(stderr)
  assert.equal(nativeFeatures.astc, 1, "Pass 1 (native) must report astc=1 on SwiftShader")
  assert.equal(nativeFeatures.etc2, 1, "Pass 1 (native) must report etc2=1 on SwiftShader")
}

/* A hardware adapter at GL 4.6 runs every smoke case: no failures, no skips. Native
 * ASTC/ETC2 depend on the GPU, so only the CPU-decoded pass's switches are fixed. */
export function assertHardwareSmokeClean(stdout: string, stderr: string): void {
  const { nativePass, cpuDecodedPass } = parseSmokePasses(stdout)
  for (const pass of [nativePass, cpuDecodedPass]) {
    assert.deepEqual(pass.normalizedFailures, [], `${pass.label} pass failed on hardware`)
    assert.deepEqual(pass.normalizedSkips, [], `Cases skipped on hardware since "${pass.label}"`)
  }
  assertDeviceSequence(stderr)
}

/**
 * Every device reports its features once, and the devices come in the order of SMOKE_DEVICES. The
 * features alone don't show that: a GPU without ASTC and ETC2 reports the same in both passes.
 */
function assertDeviceSequence(stderr: string): OptionalFeatures {
  const devices = parseDeviceLogs(stderr)
  assert.equal(devices.length, SMOKE_DEVICES.length, "Wrong number of devices in wink_smoke")
  const features = devices.map((device, index) => {
    assert.equal(device.features.length, 1, `Feature lines of device "${SMOKE_DEVICES[index]}"`)
    return device.features[0]!
  })
  assert.deepEqual(
    devices.flatMap((device, index) => (device.triesPipelineLimits ? [index] : [])),
    [CPU_DECODED_DEVICE],
    "The pipeline limits must be tried out right after the cpu-decoded pass",
  )

  const nativeFeatures = features[0]!
  for (const [index, reported] of features.entries()) {
    const expected =
      index === CPU_DECODED_DEVICE ? { ...nativeFeatures, astc: 0, etc2: 0 } : nativeFeatures
    assert.deepEqual(reported, expected, `Features of device "${SMOKE_DEVICES[index]}"`)
  }
  return nativeFeatures
}
