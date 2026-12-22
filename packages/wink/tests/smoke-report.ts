import assert from "node:assert/strict"

export const SMOKE_PASS_LABEL = {
  NATIVE: "native compression",
  CPU_DECODED: "cpu-decoded compression",
} as const

export const PASS_PLACEHOLDER = "<pass>"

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
  "norm16 attachments skipped (GL 4.3 needed)",
  "flat varyings skipped (GL 3.3 needed)",
  "flat indices stored by a shader: skipped (GL 4.3 needed)",
  "shader barriers skipped (GL 4.3 needed)",
  "broadcast color skipped (GL 4.3 needed)",
  "<pass>: multidraw quads skipped (compat 3.2)",
  "<pass>: vertex offsets skipped (core 3.2)",
  "<pass>: indexed indirect skipped (core 3.2)",
  "<pass>: depth split skipped (no primitive-index or float32-blendable)",
]

export interface ParsedSmokePass {
  readonly label: string
  readonly normalizedFailures: readonly string[]
  readonly normalizedSkips: readonly string[]
}

export interface ParsedOptionalFeatures {
  readonly bc: number
  readonly astc: number
  readonly etc2: number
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
    if (normalized.includes(" skipped (")) {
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

function parseFeatureLine(line: string): ParsedOptionalFeatures {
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

export function parseOptionalFeatureLines(stderr: string): readonly ParsedOptionalFeatures[] {
  const prefix = "wink-gl: debug: optional features "
  const results: ParsedOptionalFeatures[] = []
  for (const rawLine of stderr.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith(prefix)) continue
    results.push(parseFeatureLine(line.slice(prefix.length)))
  }
  return results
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
  assert.deepEqual(
    cpuDecodedPass.normalizedSkips,
    EXPECTED_PER_PASS_SKIPS,
    "Pass 2 (cpu-decoded compression) normalized skip identities diverged",
  )

  const nativeFeatures = assertFeatureLinesWithCpuDecodedOff(stderr)
  assert.equal(nativeFeatures.astc, 1, "Pass 1 (native) must report astc=1 on SwiftShader")
  assert.equal(nativeFeatures.etc2, 1, "Pass 1 (native) must report etc2=1 on SwiftShader")
}

/* A hardware adapter at GL 4.6 runs every smoke case: no failures, no skips. Native
 * ASTC/ETC2 depend on the GPU, so only the CPU-decoded pass's switches are fixed. */
export function assertHardwareSmokeClean(stdout: string, stderr: string): void {
  const { nativePass, cpuDecodedPass } = parseSmokePasses(stdout)
  for (const pass of [nativePass, cpuDecodedPass]) {
    assert.deepEqual(pass.normalizedFailures, [], `${pass.label} pass failed on hardware`)
    assert.deepEqual(pass.normalizedSkips, [], `${pass.label} pass skipped cases on hardware`)
  }
  assertFeatureLinesWithCpuDecodedOff(stderr)
}

/* One line per device: the two passes, then the pipeline limit's, which switch nothing off. */
function assertFeatureLinesWithCpuDecodedOff(stderr: string): ParsedOptionalFeatures {
  const [nativeFeatures, cpuFeatures, ...laterFeatures] = parseOptionalFeatureLines(stderr)
  assert.ok(
    nativeFeatures && cpuFeatures,
    "Expected an optional feature line from each of the 2 passes",
  )
  for (const later of laterFeatures) {
    assert.deepEqual(later, nativeFeatures, "A device after the passes must match pass 1")
  }
  assert.equal(
    cpuFeatures.astc,
    0,
    "Pass 2 (cpu-decoded) must disable ASTC (astc=0) via GEX_WGPU_NO_ASTC=1",
  )
  assert.equal(
    cpuFeatures.etc2,
    0,
    "Pass 2 (cpu-decoded) must disable ETC2 (etc2=0) via GEX_WGPU_NO_ETC2=1",
  )
  return nativeFeatures
}
