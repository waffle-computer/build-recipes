import assert from "node:assert/strict"
import type { GuestOutput, WgslCacheRunOutput } from "./browser-e2e-page.ts"

export interface WgslCacheStats {
  readonly hits: number
  readonly misses: number
  readonly loaded: number
  readonly held: number
}

export interface WgslCacheBenchmarkRun {
  readonly firstFrameMs: number
  readonly hits: number
  readonly misses: number
  readonly loaded: number
  readonly cacheBytes: number
}

const GEARS_WGSL_CACHE_LINE = /GEARS_WGSL_CACHE hits=(\d+) misses=(\d+) loaded=(\d+) held=(\d+)/
const MAX_WARM_MISSES = 1

export function parseGearsWgslCacheStats(stdout: string): WgslCacheStats {
  const match = stdout.match(GEARS_WGSL_CACHE_LINE)
  assert.ok(match, `Missing GEARS_WGSL_CACHE line:\n${stdout}`)
  const [, hits, misses, loaded, held] = match.map(Number)
  return { hits, misses, loaded, held } as WgslCacheStats
}

export function assertWgslCacheTestPassed(out: GuestOutput): void {
  assert.equal(
    out.exitCode,
    0,
    `wink-wgsl-cache-test failed (exit ${out.exitCode}):\nstdout: ${out.stdout}\nstderr: ${out.stderr}`,
  )
  assert.ok(
    out.stdout.includes("WINK_WGSL_CACHE_TEST_OK"),
    `Unexpected wink-wgsl-cache-test output:\n${out.stdout}\n${out.stderr}`,
  )
}

function assertGearsRunClean(label: string, run: WgslCacheRunOutput): WgslCacheStats {
  assert.equal(run.exitCode, 0, `${label} exited ${run.exitCode}:\n${run.stdout}\n${run.stderr}`)
  assert.ok(
    run.stdout.includes("webgpu_errors=0 device_lost=0"),
    `${label} must finish with zero WebGPU errors:\n${run.stdout}`,
  )
  assert.ok(run.firstFrameLitPixels > 0, `${label} drew no gears`)
  assert.equal(run.cacheFiles.length, 1, `${label} must leave exactly one cache file`)
  return parseGearsWgslCacheStats(run.stdout)
}

/**
 * Run 1 starts cold and writes the cache (a shader asked for twice in one run
 * already hits there). Run 2 loads it, misses at most one
 * shader, and leaves the file untouched when it missed none. Run 3 loads it
 * again and hits every lookup run 1 translated.
 */
export function assertWgslCachePersistence(runs: readonly WgslCacheRunOutput[]): void {
  const [coldRun, warmRun, againRun] = runs
  assert.ok(coldRun && warmRun && againRun, "Expected three gears runs")
  const cold = assertGearsRunClean("Run 1 (cold)", coldRun)
  const warm = assertGearsRunClean("Run 2 (warm)", warmRun)
  const again = assertGearsRunClean("Run 3 (warm again)", againRun)
  const lookups = cold.hits + cold.misses

  assert.equal(cold.loaded, 0, "Run 1 starts with an empty cache")
  assert.ok(cold.misses > 0 && cold.held > 0, `Run 1 translates shaders: ${JSON.stringify(cold)}`)

  assert.equal(warm.loaded, cold.held, "Run 2 loads every entry run 1 wrote")
  assert.ok(warm.misses <= MAX_WARM_MISSES, `Run 2 misses at most one shader: ${warm.misses}`)
  assert.equal(warm.hits + warm.misses, lookups, "Run 2 asks for the same shaders as run 1")
  if (warm.misses === 0) {
    assert.deepEqual(warmRun.cacheFiles, coldRun.cacheFiles, "Run 2 missed nothing: no rewrite")
  }
  const warmFileEntries = warm.misses === 0 ? cold.held : warm.held

  assert.equal(again.loaded, warmFileEntries, "Run 3 loads the cache file run 2 left")
  assert.deepEqual(
    { hits: again.hits, misses: again.misses },
    { hits: lookups, misses: 0 },
    "Run 3 hits every shader run 1 translated",
  )
  assert.deepEqual(againRun.cacheFiles, warmRun.cacheFiles, "Run 3 missed nothing: no rewrite")
}

export function wgslCacheBenchmark(
  runs: readonly WgslCacheRunOutput[],
): readonly WgslCacheBenchmarkRun[] {
  return runs.map((run) => {
    const stats = parseGearsWgslCacheStats(run.stdout)
    return {
      firstFrameMs: Math.round(run.firstFrameMs),
      hits: stats.hits,
      misses: stats.misses,
      loaded: stats.loaded,
      cacheBytes: run.cacheFiles[0]?.size ?? 0,
    }
  })
}
