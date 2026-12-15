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
  sha256Bytes,
  SOURCE_PIN_MANIFEST_FILE,
  sourcesLock,
} from "../scripts/common.ts"
import {
  ensureDawnSourceCache,
  getTintSourcePins,
  type TintUpstreamPins,
} from "../scripts/build-tint.ts"
import {
  ensureMesaSourceCache,
  getMesaSourcePins,
  type MesaUpstreamPin,
} from "../scripts/build-wink.ts"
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

function runBackendCUnitSuite(threaded: boolean): void {
  withTempDir(threaded ? "wink-c-unit-threaded-" : "wink-c-unit-", (dir) => {
    const webgpuIncludeRoot = join(dir, "include")
    mkdirSync(join(webgpuIncludeRoot, "webgpu"), { recursive: true })
    copyFileSync(
      join(runtimePackageRoot, "browser/gpu/upstream/webgpu.h"),
      join(webgpuIncludeRoot, "webgpu/webgpu.h"),
    )

    const binPath = join(dir, "wink_backend_unit")
    const extraFlags = threaded ? ["-pthread"] : []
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
      ].concat(
        extraFlags,
        `-I${webgpuIncludeRoot}`,
        `-I${join(packageRoot, "include")}`,
        `-I${join(packageRoot, "../webgpu-sdk/include")}`,
        join(packageRoot, "src/wink_waffle.c"),
        join(packageRoot, "tests/wink_backend_unit.c"),
        "-o",
        binPath,
      ),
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
const WAIT_WORD_INDEX = 0
const WAIT_WORD_EXPECTED = 0

function waitForFlagFile(flagPath: string): void {
  const waitWord = new Int32Array(new SharedArrayBuffer(4))
  const deadline = Date.now() + CONCURRENT_CHILD_TIMEOUT_MS
  while (!existsSync(flagPath) && Date.now() < deadline) {
    Atomics.wait(waitWord, WAIT_WORD_INDEX, WAIT_WORD_EXPECTED, CONCURRENT_POLL_MS)
  }
  assert.ok(existsSync(flagPath), `Timed out waiting for ${flagPath}`)
}

function spawnConcurrentCachePublisher(
  cacheDir: string,
  pins: ReturnType<typeof getMesaSourcePins>,
  contendedFlag: string,
): ReturnType<typeof Bun.spawn> {
  const commonModulePath = join(import.meta.dir, "../scripts/common.ts")
  const childScript = [
    `import { existsSync, writeFileSync } from "node:fs";`,
    `import { join } from "node:path";`,
    `import { ensureAtomicPinnedSourceCache } from ${JSON.stringify(commonModulePath)};`,
    `const dir = ensureAtomicPinnedSourceCache({`,
    `  cacheDir: ${JSON.stringify(cacheDir)},`,
    `  prefix: "mesa-wink",`,
    `  pins: ${JSON.stringify(pins)},`,
    `  populate: (stageDir) => writeFileSync(join(stageDir, "from-loser.txt"), "loser"),`,
    `  onLockContention: () => {`,
    `    if (!existsSync(${JSON.stringify(contendedFlag)})) writeFileSync(${JSON.stringify(contendedFlag)}, "contended");`,
    `  },`,
    `});`,
    `process.stdout.write(dir);`,
  ].join("\n")
  return Bun.spawn([process.execPath, "-e", childScript], {
    stdout: "pipe",
    stderr: "pipe",
  })
}

async function cleanupSpawnedChild(
  childProc: ReturnType<typeof Bun.spawn> | undefined,
  exited: boolean,
): Promise<void> {
  if (!childProc || exited) return
  childProc.kill()
  await childProc.exited
}

async function testConcurrentStaleCacheRepairPreservesWinner(): Promise<void> {
  const root = mkdtempSync(join(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir(), "wink-stale-race-"))
  let childProc: ReturnType<typeof Bun.spawn> | undefined
  let childExited = false
  try {
    const pins = getMesaSourcePins({
      repository: sourcesLock.upstreams.mesaWink.repository,
      revision: sourcesLock.upstreams.mesaWink.revision,
    })
    const resolved = resolvePinnedSourceCache(root, "mesa-wink", pins)
    const contendedFlag = join(root, "child-contended.flag")

    /* Start from a corrupt/unstamped target directory. */
    mkdirSync(resolved.dir, { recursive: true })
    writeFileSync(join(resolved.dir, "corrupt.txt"), "incomplete")

    /* Publisher A holds the lock, quarantines corrupt targetDir, then waits deterministically
       until Publisher B observes lock contention before A completes its final rename. */
    const resultA = ensureAtomicPinnedSourceCache({
      cacheDir: root,
      prefix: "mesa-wink",
      pins,
      populate: (stageA) => writeFileSync(join(stageA, "from-winner.txt"), "winner"),
      onAfterQuarantine: () => {
        childProc = spawnConcurrentCachePublisher(root, pins, contendedFlag)
        waitForFlagFile(contendedFlag)
      },
    })

    assert.ok(childProc, "Concurrent publisher B was not spawned")
    const exitCodeB = await childProc.exited
    childExited = true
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
    await cleanupSpawnedChild(childProc, childExited)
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

function withOfflineArchiveEnv<T>(archiveDir: string | undefined, run: () => T): T {
  const prev = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir === undefined) {
    delete process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  } else {
    process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR = archiveDir
  }
  try {
    return run()
  } finally {
    if (prev === undefined) {
      delete process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
    } else {
      process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR = prev
    }
  }
}

function createOfflineTarball(
  archiveDir: string,
  topDirName: string,
  markerFile: string,
  markerContent: string,
): string {
  const stageParent = mkdtempSync(join(archiveDir, ".tar-src-"))
  try {
    const topDir = join(stageParent, topDirName)
    mkdirSync(topDir, { recursive: true })
    writeFileSync(join(topDir, markerFile), markerContent)
    const tmpTar = join(stageParent, `${topDirName}.tar.gz`)
    execFileSync("tar", ["-czf", tmpTar, "-C", stageParent, topDirName])
    const bytes = readFileSync(tmpTar)
    const sha = sha256Bytes(bytes)
    writeFileSync(join(archiveDir, `${sha}.tar.gz`), bytes)
    return sha
  } finally {
    rmSync(stageParent, { recursive: true, force: true })
  }
}

function testWinkOfflineArchiveEnforcement(): void {
  withTempDir("wink-offline-archives-", (root) => {
    const archiveDir = join(root, "archives")
    mkdirSync(archiveDir, { recursive: true })
    const mesaSha = createOfflineTarball(
      archiveDir,
      "mesa-wink-test",
      "meson.build",
      "project('m')\n",
    )
    const dawnSha = createOfflineTarball(archiveDir, "dawn-test", "CMakeLists.txt", "# dawn\n")
    const spvToolsSha = createOfflineTarball(archiveDir, "spv-tools-test", "tools.txt", "ok\n")
    const spvHeadersSha = createOfflineTarball(
      archiveDir,
      "spv-headers-test",
      "headers.txt",
      "ok\n",
    )

    const mesaPin: MesaUpstreamPin = {
      repository: "https://invalid.example.test/mesa-wink.git",
      revision: sourcesLock.upstreams.mesaWink.revision,
      archiveSha256: mesaSha,
    }
    const tintPins: TintUpstreamPins = {
      dawn: {
        repository: "https://invalid.example.test/dawn.git",
        revision: sourcesLock.upstreams.dawn.revision,
        archiveSha256: dawnSha,
      },
      spirvTools: {
        repository: "https://invalid.example.test/spirv-tools.git",
        revision: sourcesLock.upstreams.spirvTools.revision,
        archiveSha256: spvToolsSha,
      },
      spirvHeaders: {
        repository: "https://invalid.example.test/spirv-headers.git",
        revision: sourcesLock.upstreams.spirvHeaders.revision,
        archiveSha256: spvHeadersSha,
      },
    }

    /* 1. Complete verified archives populate cold caches offline with zero git/network calls. */
    const mesaDir = withOfflineArchiveEnv(archiveDir, () =>
      ensureMesaSourceCache({ cacheDir: join(root, "mesa-complete"), pin: mesaPin }),
    )
    assert.ok(existsSync(join(mesaDir, "meson.build")))

    const dawnDir = withOfflineArchiveEnv(archiveDir, () =>
      ensureDawnSourceCache({ cacheDir: join(root, "dawn-complete"), upstreams: tintPins }),
    )
    assert.ok(existsSync(join(dawnDir, "CMakeLists.txt")))
    assert.ok(existsSync(join(dawnDir, "third_party/spirv-tools/src/tools.txt")))
    assert.ok(existsSync(join(dawnDir, "third_party/spirv-headers/src/headers.txt")))

    /* 2. Missing archives in WAFFLE_UPSTREAM_ARCHIVE_DIR fail immediately before git fetch. */
    const emptyDir = join(root, "empty")
    mkdirSync(emptyDir, { recursive: true })
    assert.throws(
      () =>
        withOfflineArchiveEnv(emptyDir, () =>
          ensureMesaSourceCache({ cacheDir: join(root, "mesa-missing"), pin: mesaPin }),
        ),
      /Strict offline mode.*missing pinned mesa-wink archive/,
    )
    assert.throws(
      () =>
        withOfflineArchiveEnv(emptyDir, () =>
          ensureDawnSourceCache({ cacheDir: join(root, "dawn-missing"), upstreams: tintPins }),
        ),
      /Strict offline mode.*missing pinned dawn archive/,
    )
    /* Unpinned default Dawn also fails immediately in strict offline mode without running git. */
    assert.throws(
      () =>
        withOfflineArchiveEnv(emptyDir, () =>
          ensureDawnSourceCache({ cacheDir: join(root, "dawn-unpinned") }),
        ),
      /Strict offline mode.*missing pinned archiveSha256 for dawn/,
    )

    /* 3. Corrupt archives fail SHA-256 verification immediately before git fetch. */
    const corruptDir = join(root, "corrupt")
    mkdirSync(corruptDir, { recursive: true })
    writeFileSync(join(corruptDir, `${mesaSha}.tar.gz`), "bad-mesa-bytes")
    writeFileSync(join(corruptDir, `${dawnSha}.tar.gz`), "bad-dawn-bytes")
    assert.throws(
      () =>
        withOfflineArchiveEnv(corruptDir, () =>
          ensureMesaSourceCache({ cacheDir: join(root, "mesa-corrupt"), pin: mesaPin }),
        ),
      /Strict offline mode.*mesa-wink archive checksum mismatch/,
    )
    assert.throws(
      () =>
        withOfflineArchiveEnv(corruptDir, () =>
          ensureDawnSourceCache({ cacheDir: join(root, "dawn-corrupt"), upstreams: tintPins }),
        ),
      /Strict offline mode.*dawn archive checksum mismatch/,
    )
  })
}

describe("Wink backend C unit suite (P1 #1, #2, #4 + bounds & direct surface)", () => {
  test("compiles and passes wink_waffle.c with ASan/UBSan", () => runBackendCUnitSuite(false))
  test("compiles and passes threaded wink_waffle.c with ASan/UBSan", () =>
    runBackendCUnitSuite(true))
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

describe("Wink strict offline archive enforcement (P1 #4)", () => {
  test(
    "enforces WAFFLE_UPSTREAM_ARCHIVE_DIR for Mesa and Dawn/Tint with complete/missing/corrupt archives",
    testWinkOfflineArchiveEnforcement,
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
