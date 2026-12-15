import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { describe, test } from "bun:test"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ensureAtomicPinnedSourceCache,
  isPinnedSourceCacheValid,
  packageRoot,
  resolvePinnedSourceCache,
  runtimePackageRoot,
  SOURCE_PIN_MANIFEST_FILE,
  sourcesLock,
} from "../scripts/common.ts"
import {
  ensureDawnSourceCache,
  getTintSourcePins,
  type TintUpstreamPins,
} from "../scripts/build-tint.ts"
import { ensureMesaSourceCache, getMesaSourcePins } from "../scripts/build-wink.ts"
import {
  assertSmokePassesAndFeatureChange,
  EXPECTED_PER_PASS_FAILURES,
  EXPECTED_PER_PASS_SKIPS,
  PASS_PLACEHOLDER,
  SMOKE_PASS_LABEL,
} from "./smoke-report.ts"

function withTempDir<T>(prefix: string, run: (dir: string) => T): T {
  const base = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
  const dir = mkdtempSync(join(base, prefix))
  try {
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function listHiddenEntries(dir: string): string[] {
  return readdirSync(dir).filter((entry) => entry.startsWith("."))
}

function buildSyntheticSmokePass(label: string): string {
  const lines = [`-- ${label}`].concat(
    EXPECTED_PER_PASS_FAILURES.map((entry) => entry.replaceAll(PASS_PLACEHOLDER, label)),
    EXPECTED_PER_PASS_SKIPS.map((entry) => entry.replaceAll(PASS_PLACEHOLDER, label)),
  )
  return lines.join("\n")
}

function runBackendCUnitSuite(): void {
  withTempDir("wink-c-unit-", (dir) => {
    const webgpuIncludeRoot = join(dir, "include")
    mkdirSync(join(webgpuIncludeRoot, "webgpu"), { recursive: true })
    copyFileSync(
      join(runtimePackageRoot, "browser/gpu/upstream/webgpu.h"),
      join(webgpuIncludeRoot, "webgpu/webgpu.h"),
    )

    const binPath = join(dir, "wink_backend_unit")
    execFileSync(
      "clang",
      [
        "-std=c11",
        "-O1",
        "-g",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-fsanitize=address,undefined",
        "-fno-omit-frame-pointer",
        `-I${webgpuIncludeRoot}`,
        `-I${join(packageRoot, "include")}`,
        `-I${join(packageRoot, "../webgpu-sdk/include")}`,
        join(packageRoot, "src/wink_waffle.c"),
        join(packageRoot, "tests/wink_backend_unit.c"),
        "-o",
        binPath,
      ],
      { stdio: "inherit" },
    )

    const stdout = execFileSync(binPath, [], { encoding: "utf8" })
    assert.ok(stdout.includes("WINK_BACKEND_UNIT_OK"), `Unexpected unit output: ${stdout}`)
  })
}

function testTintNestedPinCacheInvalidation(): void {
  withTempDir("wink-tint-cache-", (cacheDir) => {
    const baseUpstreams: TintUpstreamPins = {
      dawn: {
        repository: sourcesLock.upstreams.dawn.repository,
        revision: sourcesLock.upstreams.dawn.revision,
      },
      spirvTools: {
        repository: sourcesLock.upstreams.spirvTools.repository,
        revision: sourcesLock.upstreams.spirvTools.revision,
      },
      spirvHeaders: {
        repository: sourcesLock.upstreams.spirvHeaders.repository,
        revision: sourcesLock.upstreams.spirvHeaders.revision,
      },
    }
    const updatedUpstreams: TintUpstreamPins = {
      ...baseUpstreams,
      spirvHeaders: {
        repository: baseUpstreams.spirvHeaders.repository,
        revision: "ffffffffffffffffffffffffffffffffffffffff",
      },
    }

    let populateCalls = 0
    const populateStub = (stageDir: string, upstreams: TintUpstreamPins) => {
      populateCalls += 1
      writeFileSync(join(stageDir, "marker.txt"), upstreams.spirvHeaders.revision)
    }

    const dirA = ensureDawnSourceCache({
      cacheDir,
      upstreams: baseUpstreams,
      populate: populateStub,
    })
    assert.equal(populateCalls, 1)
    assert.ok(existsSync(join(dirA, SOURCE_PIN_MANIFEST_FILE)))

    /* Warm reuse when every pin matches. */
    const dirAReuse = ensureDawnSourceCache({
      cacheDir,
      upstreams: baseUpstreams,
      populate: populateStub,
    })
    assert.equal(dirAReuse, dirA)
    assert.equal(populateCalls, 1)

    /* Old checkout stamped with old spirvHeaders must be rejected for updated pins. */
    assert.equal(isPinnedSourceCacheValid(dirA, getTintSourcePins(updatedUpstreams)), false)

    /* Changing ONLY spirvHeaders produces a new cache directory and repopulates cleanly. */
    const dirB = ensureDawnSourceCache({
      cacheDir,
      upstreams: updatedUpstreams,
      populate: populateStub,
    })
    assert.notEqual(dirB, dirA)
    assert.equal(populateCalls, 2)
    assert.equal(
      readFileSync(join(dirB, "marker.txt"), "utf8"),
      updatedUpstreams.spirvHeaders.revision,
    )
    assert.equal(isPinnedSourceCacheValid(dirB, getTintSourcePins(updatedUpstreams)), true)
    assert.deepEqual(listHiddenEntries(cacheDir), [])
  })
}

function testMesaAtomicCacheRaceAndPinChange(): void {
  withTempDir("wink-mesa-cache-", (cacheDir) => {
    const pinA = {
      repository: sourcesLock.upstreams.mesaWink.repository,
      revision: sourcesLock.upstreams.mesaWink.revision,
    }
    const pinB = {
      repository: pinA.repository,
      revision: "1111111111111111111111111111111111111111",
    }
    const resolvedA = resolvePinnedSourceCache(cacheDir, "mesa-wink", getMesaSourcePins(pinA))

    /* Simulate another process publishing targetDir while our populate runs. */
    const published = ensureMesaSourceCache({
      cacheDir,
      pin: pinA,
      populate: (stageDir) => {
        writeFileSync(join(stageDir, "from-loser.txt"), "loser")
        mkdirSync(resolvedA.dir, { recursive: true })
        writeFileSync(join(resolvedA.dir, "from-winner.txt"), "winner")
        writeFileSync(
          join(resolvedA.dir, SOURCE_PIN_MANIFEST_FILE),
          JSON.stringify({
            schemaVersion: 1,
            key: resolvedA.key,
            pins: resolvedA.pins,
          }),
        )
      },
    })
    assert.equal(published, resolvedA.dir)
    assert.ok(existsSync(join(published, "from-winner.txt")))
    assert.equal(existsSync(join(published, "from-loser.txt")), false)
    assert.equal(isPinnedSourceCacheValid(published, getMesaSourcePins(pinB)), false)

    const dirB = ensureMesaSourceCache({
      cacheDir,
      pin: pinB,
      populate: (stageDir) => writeFileSync(join(stageDir, "rev.txt"), pinB.revision),
    })
    assert.notEqual(dirB, published)
    assert.equal(readFileSync(join(dirB, "rev.txt"), "utf8"), pinB.revision)
    assert.deepEqual(listHiddenEntries(cacheDir), [])
  })
}

const CONCURRENT_CHILD_TIMEOUT_MS = 10_000
const CONCURRENT_POLL_MS = 10
const CONCURRENT_LOCK_HOLD_MS = 50
const WAIT_WORD_INDEX = 0
const WAIT_WORD_EXPECTED = 0

async function testConcurrentStaleCacheRepairPreservesWinner(): Promise<void> {
  const root = mkdtempSync(join(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir(), "wink-stale-race-"))
  try {
    const pins = getMesaSourcePins({
      repository: sourcesLock.upstreams.mesaWink.repository,
      revision: sourcesLock.upstreams.mesaWink.revision,
    })
    const resolved = resolvePinnedSourceCache(root, "mesa-wink", pins)

    /* Start from a corrupt/unstamped target directory. */
    mkdirSync(resolved.dir, { recursive: true })
    writeFileSync(join(resolved.dir, "corrupt.txt"), "incomplete")

    const commonModulePath = join(import.meta.dir, "../scripts/common.ts")
    const childReadyFile = join(root, "child-populated.flag")
    const childScript = [
      `import { writeFileSync } from "node:fs";`,
      `import { join } from "node:path";`,
      `import { ensureAtomicPinnedSourceCache } from ${JSON.stringify(commonModulePath)};`,
      `const dir = ensureAtomicPinnedSourceCache({`,
      `  cacheDir: ${JSON.stringify(root)},`,
      `  prefix: "mesa-wink",`,
      `  pins: ${JSON.stringify(pins)},`,
      `  populate: (stageDir) => {`,
      `    writeFileSync(join(stageDir, "from-loser.txt"), "loser");`,
      `    writeFileSync(${JSON.stringify(childReadyFile)}, "ready");`,
      `  },`,
      `});`,
      `process.stdout.write(dir);`,
    ].join("\n")

    let childProc: ReturnType<typeof Bun.spawn> | undefined
    const waitWord = new Int32Array(new SharedArrayBuffer(4))

    /* Publisher A holds the lock, quarantines corrupt targetDir, then pauses while
       Publisher B populates and reaches acquireDirLock before A's final rename. */
    const resultA = ensureAtomicPinnedSourceCache({
      cacheDir: root,
      prefix: "mesa-wink",
      pins,
      populate: (stageA) => writeFileSync(join(stageA, "from-winner.txt"), "winner"),
      onAfterQuarantine: () => {
        childProc = Bun.spawn([process.execPath, "-e", childScript], {
          stdout: "pipe",
          stderr: "pipe",
        })
        const deadline = Date.now() + CONCURRENT_CHILD_TIMEOUT_MS
        while (!existsSync(childReadyFile) && Date.now() < deadline) {
          Atomics.wait(waitWord, WAIT_WORD_INDEX, WAIT_WORD_EXPECTED, CONCURRENT_POLL_MS)
        }
        assert.ok(existsSync(childReadyFile), "Concurrent publisher B did not finish populate")
        Atomics.wait(waitWord, WAIT_WORD_INDEX, WAIT_WORD_EXPECTED, CONCURRENT_LOCK_HOLD_MS)
      },
    })

    assert.ok(childProc, "Concurrent publisher B was not spawned")
    const exitCodeB = await childProc.exited
    const stdoutB = await new Response(childProc.stdout as ReadableStream<Uint8Array>).text()
    const stderrB = await new Response(childProc.stderr as ReadableStream<Uint8Array>).text()
    assert.equal(exitCodeB, 0, `Concurrent publisher B failed: ${stderrB}`)
    assert.equal(resultA, resolved.dir)
    assert.equal(stdoutB, resolved.dir)
    assert.ok(existsSync(join(resolved.dir, "from-winner.txt")))
    assert.equal(existsSync(join(resolved.dir, "from-loser.txt")), false)
    assert.equal(existsSync(join(resolved.dir, "corrupt.txt")), false)
    assert.deepEqual(listHiddenEntries(root), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function testSmokeReportAcceptsValidPasses(): void {
  const stdout = [
    buildSyntheticSmokePass(SMOKE_PASS_LABEL.NATIVE),
    buildSyntheticSmokePass(SMOKE_PASS_LABEL.CPU_DECODED),
    "WAFFLE_SMOKE_SUMMARY failed=128 webgpu_errors=0 device_lost=0",
  ].join("\n")
  const stderr = [
    "gex-wgpu: optional features bc=1 astc=1 etc2=1 depth32s8=1",
    "gex-wgpu: optional features bc=1 astc=0 etc2=0 depth32s8=1",
  ].join("\n")

  assertSmokePassesAndFeatureChange(stdout, stderr)
}

function testSmokeReportRejectsDrift(): void {
  const stdout = [
    buildSyntheticSmokePass(SMOKE_PASS_LABEL.NATIVE),
    buildSyntheticSmokePass(SMOKE_PASS_LABEL.CPU_DECODED),
  ].join("\n")
  const unchangedStderr = [
    "gex-wgpu: optional features bc=1 astc=1 etc2=1 depth32s8=1",
    "gex-wgpu: optional features bc=1 astc=1 etc2=1 depth32s8=1",
  ].join("\n")
  assert.throws(() => assertSmokePassesAndFeatureChange(stdout, unchangedStderr))

  const driftedStdout = stdout.replace("FAIL versions too low", "FAIL unexpected regression")
  const validStderr = [
    "gex-wgpu: optional features bc=1 astc=1 etc2=1 depth32s8=1",
    "gex-wgpu: optional features bc=1 astc=0 etc2=0 depth32s8=1",
  ].join("\n")
  assert.throws(() => assertSmokePassesAndFeatureChange(driftedStdout, validStderr))
}

describe("Wink backend C unit suite (P1 #1, #2, #4 + bounds & direct surface)", () => {
  test("compiles and passes wink_waffle.c with ASan/UBSan", runBackendCUnitSuite)
})

describe("Wink full-pin atomic source cache (P1 #3)", () => {
  test(
    "changing only spirvHeaders changes Tint cache key and refuses old checkout",
    testTintNestedPinCacheInvalidation,
  )
  test(
    "handles concurrent publication race and Mesa full-pin validation atomically",
    testMesaAtomicCacheRaceAndPinChange,
  )
  test(
    "concurrent stale-cache repair preserves the valid winner without eviction",
    testConcurrentStaleCacheRepairPreservesWinner,
  )
})

describe("Wink smoke report per-pass identity and feature-change assertions", () => {
  test(
    "accepts matching per-pass identities with astc/etc2 disabled in pass 2",
    testSmokeReportAcceptsValidPasses,
  )
  test(
    "rejects unchanged feature flags or diverged failure identities",
    testSmokeReportRejectsDrift,
  )
})
