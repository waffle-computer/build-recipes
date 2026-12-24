import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { beforeAll, describe, test } from "bun:test"
import {
  chmodSync,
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
  readWasiLibcPin,
  releaseDownload,
  wasiTarget,
  type WasiLibcPin,
} from "@waffle-os/runtime/tooling"
import { writeCacheFileAtomic } from "../../../tools/runtime-bootstrap.ts"
import {
  applyEnvOverrides,
  buildRoot,
  ensureAtomicPinnedSourceCache,
  isPinnedSourceCacheValid,
  packageRoot,
  resolveOfflineSysrootEnv,
  resolvePinnedSourceCache,
  restoreEnv,
  runtimePackageRoot,
  sha256Bytes,
  sha256File,
  SOURCE_PIN_MANIFEST_FILE,
  sourcesLock,
  type SysrootInstaller,
} from "../scripts/common.ts"
import {
  buildTint,
  ensureDawnSourceCache,
  getTintSourcePins,
  type TintUpstreamPins,
} from "../scripts/build-tint.ts"
import {
  buildWink,
  ensureMesaSourceCache,
  getMesaSourcePins,
  type MesaUpstreamPin,
} from "../scripts/build-wink.ts"
import { createMesaFixture, MESA_FIXTURE_SOURCE } from "./mesa-fixture.ts"
import { buildWinkDemos, buildWinkLifecycleTestWasm } from "../scripts/build-demos.ts"
import {
  assertNoDebugOrNameCustomSections,
  findForbiddenDebugOrNameSections,
  parseWasmCustomSectionNames,
} from "../scripts/wasm-sections.ts"
import {
  assertHardwareSmokeClean,
  assertSmokePassesAndFeatureChange,
  EXPECTED_PER_PASS_FAILURES,
  EXPECTED_PER_PASS_SKIPS,
  EXPECTED_SKIPS_AFTER_PASSES,
  PASS_PLACEHOLDER,
  SMOKE_DEVICES,
  SMOKE_PASS_LABEL,
} from "./smoke-report.ts"
import {
  assertAstStrongCasWgsl,
  assertIrStrongCasWgsl,
  EXPECTED_AST_WGSL,
  EXPECTED_IR_WGSL,
  runTintStrongCasUnitSuite,
} from "./tint-strong-cas.ts"
import { runTintPrimitiveIndexUnitSuite } from "./tint-primitive-index.ts"

/**
 * Hang cap for tests that run clang, spawn child processes, or hash and extract real
 * archives. Bun's 5 s default is too tight on a loaded host for any of these.
 */
const SUBPROCESS_TEST_TIMEOUT_MS = 120_000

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

const WGSL_CACHE_UNIT_BUILD_ID = "wink-unit-test"

function runWgslCacheCUnitSuite(): void {
  withTempDir("wink-wgsl-cache-unit-", (dir) => {
    const binPath = join(dir, "wink_wgsl_cache_unit")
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
        `-DWINK_BUILD_ID="${WGSL_CACHE_UNIT_BUILD_ID}"`,
        `-I${join(packageRoot, "include")}`,
        join(packageRoot, "src/wink_wgsl_cache.c"),
        join(packageRoot, "tests/wink_wgsl_cache_unit.c"),
        "-o",
        binPath,
      ],
      { stdio: "inherit" },
    )
    const scratch = join(dir, "scratch")
    mkdirSync(scratch)
    const stdout = execFileSync(binPath, [], {
      encoding: "utf8",
      env: { ...process.env, TMPDIR: scratch },
    })
    assert.ok(stdout.includes("WINK_WGSL_CACHE_UNIT_OK"), `Unexpected unit output: ${stdout}`)
  })
}

const MIP_CENTRE_UNIT_FLAGS = {
  SINGLE: ["-fsanitize=address,undefined"],
  THREADED: ["-fsanitize=address,undefined", "-pthread"],
  RACES: ["-fsanitize=thread", "-pthread"],
} as const

function runMipCentreCUnitSuite(flags: readonly string[]): void {
  withTempDir("wink-mip-centre-unit-", (dir) => {
    const webgpuIncludeRoot = join(dir, "include")
    mkdirSync(join(webgpuIncludeRoot, "webgpu"), { recursive: true })
    copyFileSync(
      join(runtimePackageRoot, "browser/gpu/upstream/webgpu.h"),
      join(webgpuIncludeRoot, "webgpu/webgpu.h"),
    )
    const binPath = join(dir, "wink_mip_centre_unit")
    execFileSync(
      "clang",
      ["-std=gnu11", "-O1", "-g", "-Wall", "-Wextra", "-Werror", "-fno-omit-frame-pointer"].concat(
        flags,
        `-I${webgpuIncludeRoot}`,
        `-I${join(packageRoot, "include")}`,
        join(packageRoot, "src/wink_mip_centre.c"),
        join(packageRoot, "tests/wink_mip_centre_unit.c"),
        "-lm",
        "-o",
        binPath,
      ),
      { stdio: "inherit" },
    )
    const stdout = execFileSync(binPath, [], { encoding: "utf8" })
    assert.ok(stdout.includes("WINK_MIP_CENTRE_UNIT_OK"), `Unexpected unit output: ${stdout}`)
  })
}

function testTintNestedPinCacheInvalidation(): void {
  withTempDir("wink-tint-cache-", (cacheDir) => {
    const baseUpstreams: TintUpstreamPins = {
      dawn: {
        repository: sourcesLock.upstreams.dawn.repository,
        revision: sourcesLock.upstreams.dawn.revision,
      },
      abseilCpp: {
        repository: sourcesLock.upstreams.abseilCpp.repository,
        revision: sourcesLock.upstreams.abseilCpp.revision,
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
    const pinA = sourcesLock.upstreams.mesaWink
    const pinB = {
      ...pinA,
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
    const pins = getMesaSourcePins()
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

const SMOKE_SUMMARY = "WAFFLE_SMOKE_SUMMARY failed=0 webgpu_errors=0 device_lost=0"
const SWIFTSHADER_SMOKE_STDOUT = [
  buildSyntheticSmokePass(SMOKE_PASS_LABEL.NATIVE),
  buildSyntheticSmokePass(SMOKE_PASS_LABEL.CPU_DECODED),
]
  .concat(EXPECTED_SKIPS_AFTER_PASSES, SMOKE_SUMMARY)
  .join("\n")
const COMPRESSED_FEATURES = "bc=1 astc=1 etc2=1 depth32s8=1"
const NO_ASTC_ETC2_FEATURES = "bc=1 astc=0 etc2=0 depth32s8=1"

function buildSyntheticDevice(features: string): readonly string[] {
  return [
    'wink-gl: debug: WebGPU device: vendor "google"',
    `wink-gl: debug: optional features ${features}`,
  ]
}

/** One entry per device, each the lines it logs, in the order wink_smoke opens them. */
function buildSyntheticDevices(nativeFeatures: string): readonly (readonly string[])[] {
  return SMOKE_DEVICES.map((label) => {
    if (label !== SMOKE_PASS_LABEL.CPU_DECODED) return buildSyntheticDevice(nativeFeatures)
    return buildSyntheticDevice(NO_ASTC_ETC2_FEATURES).concat(
      "wink-gl: warning: GEX_WGPU_KEPT_COMPUTE=-1 is not a whole number, using 4096",
    )
  })
}

function smokeStderr(devices: readonly (readonly string[])[]): string {
  return devices.flat().join("\n")
}

function testSmokeReportAcceptsValidPasses(): void {
  assertSmokePassesAndFeatureChange(
    SWIFTSHADER_SMOKE_STDOUT,
    smokeStderr(buildSyntheticDevices(COMPRESSED_FEATURES)),
  )
}

function testSmokeReportRejectsDrift(): void {
  const devices = buildSyntheticDevices(COMPRESSED_FEATURES)
  const stderr = smokeStderr(devices)
  const drifted = SWIFTSHADER_SMOKE_STDOUT.replace(
    "FAIL versions too low",
    "FAIL unexpected regression",
  )
  assert.throws(() => assertSmokePassesAndFeatureChange(drifted, stderr))

  const unchanged = stderr.replace(NO_ASTC_ETC2_FEATURES, COMPRESSED_FEATURES)
  assert.throws(() => assertSmokePassesAndFeatureChange(SWIFTSHADER_SMOKE_STDOUT, unchanged))

  const lastWithoutAstc = devices.slice(0, -1).concat([buildSyntheticDevice(NO_ASTC_ETC2_FEATURES)])
  assert.throws(() =>
    assertSmokePassesAndFeatureChange(SWIFTSHADER_SMOKE_STDOUT, smokeStderr(lastWithoutAstc)),
  )
}

function testSmokeReportRejectsMissingSkips(): void {
  const stderr = smokeStderr(buildSyntheticDevices(COMPRESSED_FEATURES))
  const lines = SWIFTSHADER_SMOKE_STDOUT.split("\n")
  const perPass = EXPECTED_PER_PASS_SKIPS.flatMap((entry) =>
    Object.values(SMOKE_PASS_LABEL).map((label) => entry.replaceAll(PASS_PLACEHOLDER, label)),
  )
  for (const skip of perPass.concat(EXPECTED_SKIPS_AFTER_PASSES)) {
    const first = lines.indexOf(skip)
    assert.ok(first >= 0, skip)
    for (const index of new Set([first, lines.lastIndexOf(skip)])) {
      const stdout = lines.toSpliced(index, 1).join("\n")
      assert.throws(() => assertSmokePassesAndFeatureChange(stdout, stderr), `${skip} is missed`)
    }
  }
}

/** Skips of wink_smoke.c that no baseline has, because SwiftShader does not reach them. */
const HARDWARE_SKIPS: readonly string[] = [
  "scratch target fetched: skipped, no framebuffer fetch",
  "a dispatch with few handles: skipped, there are more than 16384",
  "large buffers: the device binds 134217728 bytes, skipped",
  "skipped, no compute shaders on this device: partial store, layer rgba8",
  "gs indices, beside a vertex shader's stores: no storage blocks",
]

function testSmokeReportRejectsHardwareSkips(): void {
  const native = `-- ${SMOKE_PASS_LABEL.NATIVE}`
  const cpuDecoded = `-- ${SMOKE_PASS_LABEL.CPU_DECODED}`
  const stderr = smokeStderr(buildSyntheticDevices(NO_ASTC_ETC2_FEATURES))
  assertHardwareSmokeClean([native, cpuDecoded, SMOKE_SUMMARY].join("\n"), stderr)

  const skips = EXPECTED_PER_PASS_SKIPS.concat(EXPECTED_SKIPS_AFTER_PASSES, HARDWARE_SKIPS)
  for (const skip of skips) {
    const inNative = [native, skip, cpuDecoded, SMOKE_SUMMARY].join("\n")
    const inCpuDecoded = [native, cpuDecoded, skip, SMOKE_SUMMARY].join("\n")
    assert.throws(() => assertHardwareSmokeClean(inNative, stderr), `${skip} passes`)
    assert.throws(() => assertHardwareSmokeClean(inCpuDecoded, stderr), `${skip} passes`)
  }
}

/** With ASTC and ETC2 both absent, no device can be told from another by its features. */
function testSmokeReportRejectsBrokenDeviceSequence(): void {
  const stdout = [
    `-- ${SMOKE_PASS_LABEL.NATIVE}`,
    `-- ${SMOKE_PASS_LABEL.CPU_DECODED}`,
    SMOKE_SUMMARY,
  ].join("\n")
  const devices = buildSyntheticDevices(NO_ASTC_ETC2_FEATURES)
  const extra = buildSyntheticDevice(NO_ASTC_ETC2_FEATURES)
  const rejects = (broken: readonly (readonly string[])[], what: string): void => {
    assert.throws(() => assertHardwareSmokeClean(stdout, smokeStderr(broken)), what)
  }

  for (const [index, label] of SMOKE_DEVICES.entries()) {
    const device = devices[index]!
    const silent = device.filter((line) => !line.includes("optional features"))
    rejects(devices.toSpliced(index, 1), `${label}: device missing`)
    rejects(devices.toSpliced(index, 1, silent), `${label}: feature line missing`)
    rejects(devices.toSpliced(index, 1, device.concat(device[1]!)), `${label}: two feature lines`)
  }
  rejects(devices.concat([extra]), "one device too many")
  const cpuDecoded = SMOKE_DEVICES.indexOf(SMOKE_PASS_LABEL.CPU_DECODED)
  rejects(devices.toSpliced(cpuDecoded, 1).concat([extra]), "a later device for the second pass")
}

const NETWORK_TRAP_COMMANDS = ["curl", "gh", "git", "wget", "uv"] as const
/** Reading a tarball's commit id uses git without the network, so the trap runs the real one. */
const LOCAL_GIT_PASS_THROUGH = `[ "$1" = get-tar-commit-id ] && exec ${JSON.stringify(Bun.which("git"))} "$@"\n`
const SHA256_HEX_RE = /^[a-f0-9]{64}$/

function createNetworkTrapBin(trapDir: string): {
  readonly binDir: string
  readonly logFile: string
} {
  const binDir = join(trapDir, "bin")
  const logFile = join(trapDir, "network-attempted.log")
  mkdirSync(binDir, { recursive: true })
  for (const cmd of NETWORK_TRAP_COMMANDS) {
    const scriptPath = join(binDir, cmd)
    writeFileSync(
      scriptPath,
      `#!/bin/sh\n${LOCAL_GIT_PASS_THROUGH}echo "${cmd} $*" >> ${JSON.stringify(logFile)}\nexit 99\n`,
    )
    chmodSync(scriptPath, 0o755)
  }
  return { binDir, logFile }
}

function withScopedEnv<T>(
  overrides: Readonly<Record<string, string | undefined>>,
  run: () => T,
): T {
  const saved = applyEnvOverrides(overrides)
  try {
    return run()
  } finally {
    restoreEnv(saved)
  }
}

interface RealArchiveSpec {
  readonly label: string
  readonly url: string
  readonly sha256: string
}

const TEST_REAL_ARCHIVE_CACHE = join(buildRoot, "test-offline-archives")
/** Network hang cap per pinned upstream tarball; Dawn alone is tens of MB. */
const REAL_ARCHIVE_DOWNLOAD_TIMEOUT_MS = 180_000
/** Hang cap for prefetching every real pinned archive into a cold cache. */
const REAL_ARCHIVE_PREFETCH_TIMEOUT_MS = 600_000

const { dawn, abseilCpp, spirvTools, spirvHeaders, mesaWink } = sourcesLock.upstreams
const REAL_TINT_ARCHIVES: readonly RealArchiveSpec[] = [
  { label: "dawn", url: dawn.archive, sha256: dawn.archiveSha256 },
  { label: "abseil-cpp", url: abseilCpp.archive, sha256: abseilCpp.archiveSha256 },
  { label: "spirv-tools", url: spirvTools.archive, sha256: spirvTools.archiveSha256 },
  { label: "spirv-headers", url: spirvHeaders.archive, sha256: spirvHeaders.archiveSha256 },
]
const REAL_MESA_ARCHIVE: RealArchiveSpec = {
  label: "mesa-wink",
  url: mesaWink.archive,
  sha256: mesaWink.archiveSha256,
}

function realArchiveFilename(spec: RealArchiveSpec): string {
  return `${spec.sha256}.tar.gz`
}

/** Verified local copy of a pinned archive: WAFFLE_UPSTREAM_ARCHIVE_DIR first, then the test cache. */
function findVerifiedRealArchive(spec: RealArchiveSpec): string | undefined {
  const filename = realArchiveFilename(spec)
  const envDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  const candidates = (envDir ? [join(envDir, filename)] : []).concat([
    join(TEST_REAL_ARCHIVE_CACHE, filename),
  ])
  return candidates.find((path) => existsSync(path) && sha256File(path) === spec.sha256)
}

async function prefetchRealArchive(spec: RealArchiveSpec): Promise<void> {
  if (findVerifiedRealArchive(spec)) return
  const response = await releaseDownload(spec.url, {
    timeoutMs: REAL_ARCHIVE_DOWNLOAD_TIMEOUT_MS,
    expectedSha256: spec.sha256,
  })
  assert.ok(response.ok, `${spec.label} archive download failed: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(sha256Bytes(bytes), spec.sha256, `Downloaded ${spec.label} SHA-256 mismatch`)
  /* Temp file + rename; the temp file is removed if the write fails. */
  writeCacheFileAtomic(TEST_REAL_ARCHIVE_CACHE, realArchiveFilename(spec), bytes)
}

/** Fills the test archive cache once, outside any single test's timeout. */
async function prefetchRealArchives(): Promise<void> {
  await Promise.all(REAL_TINT_ARCHIVES.concat([REAL_MESA_ARCHIVE]).map(prefetchRealArchive))
}

function stageRealArchive(targetDir: string, spec: RealArchiveSpec): string {
  const source = findVerifiedRealArchive(spec)
  assert.ok(source, `${spec.label} archive was not prefetched into ${TEST_REAL_ARCHIVE_CACHE}`)
  mkdirSync(targetDir, { recursive: true })
  const dest = join(targetDir, realArchiveFilename(spec))
  copyFileSync(source, dest)
  return dest
}

function stageRealTintArchives(targetDir: string): void {
  for (const spec of REAL_TINT_ARCHIVES) stageRealArchive(targetDir, spec)
}

function withNetworkTrapped<T>(
  trapDir: string,
  envOverrides: Readonly<Record<string, string | undefined>>,
  run: (logFile: string) => T,
): T {
  const { binDir, logFile } = createNetworkTrapBin(trapDir)
  const prevFetch = globalThis.fetch
  const trappedFetch = ((input: unknown) => {
    writeFileSync(logFile, `fetch ${String(input)}\n`, { flag: "a" })
    throw new Error(`NETWORK_TRAP: unexpected fetch(${String(input)})`)
  }) as unknown as typeof globalThis.fetch
  globalThis.fetch = trappedFetch
  try {
    return withScopedEnv(
      {
        ...envOverrides,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
      },
      () => run(logFile),
    )
  } finally {
    globalThis.fetch = prevFetch
  }
}

function assertCheckedInWinkArchivePins(): void {
  const entries = [
    sourcesLock.upstreams.mesaWink,
    sourcesLock.upstreams.dawn,
    sourcesLock.upstreams.abseilCpp,
    sourcesLock.upstreams.spirvTools,
    sourcesLock.upstreams.spirvHeaders,
  ]
  for (const entry of entries) {
    assert.ok(entry.archive.startsWith("https://"), `Expected archive URL: ${entry.archive}`)
    assert.match(entry.archiveSha256, SHA256_HEX_RE)
  }
}

function testWinkOfflineArchiveEnforcement(): void {
  assertCheckedInWinkArchivePins()
  withTempDir("wink-offline-archives-", (root) => {
    const archiveDir = join(root, "archives")
    mkdirSync(archiveDir, { recursive: true })
    const mesa = createMesaFixture(join(root, "mesa"))
    const mesaRevision = mesa.commit("project('m')\n")
    const dawnArchiveDir = join(root, "real-tint-archives")
    stageRealTintArchives(dawnArchiveDir)

    const mesaPin: MesaUpstreamPin = {
      repository: "https://invalid.example.test/mesa-wink.git",
      revision: mesaRevision,
      archiveSha256: mesa.archive(mesaRevision, archiveDir),
    }

    /* 1. Complete verified archives populate cold caches offline without a network call. Git only reads
     the commit that the Mesa archive records. */
    const mesaDir = withNetworkTrapped(
      join(root, "trap-complete-mesa"),
      { WAFFLE_UPSTREAM_ARCHIVE_DIR: archiveDir },
      (logFile) => {
        const dir = ensureMesaSourceCache({ cacheDir: join(root, "mesa-complete"), pin: mesaPin })
        assert.equal(existsSync(logFile), false, "Unexpected network call during Mesa offline load")
        return dir
      },
    )
    assert.ok(existsSync(join(mesaDir, MESA_FIXTURE_SOURCE)))

    /* Populate a cold Tint cache strictly using the real checked-in sources.lock.json digests. */
    const dawnDir = withNetworkTrapped(
      join(root, "trap-complete-dawn"),
      { WAFFLE_UPSTREAM_ARCHIVE_DIR: dawnArchiveDir },
      (logFile) => {
        const dir = ensureDawnSourceCache({ cacheDir: join(root, "dawn-complete") })
        assert.equal(existsSync(logFile), false, "Unexpected network call during Dawn offline load")
        return dir
      },
    )
    assert.ok(existsSync(join(dawnDir, "CMakeLists.txt")))
    assert.ok(existsSync(join(dawnDir, "third_party/abseil-cpp/absl/base/config.h")))
    assert.ok(existsSync(join(dawnDir, "third_party/spirv-tools/src/CMakeLists.txt")))
    assert.ok(
      existsSync(join(dawnDir, "third_party/spirv-headers/src/include/spirv/unified1/spirv.h")),
    )

    /* 2. Real checked-in sources.lock.json pins fail immediately on missing or corrupt Dawn archive. */
    const emptyDir = join(root, "empty")
    mkdirSync(emptyDir, { recursive: true })
    withNetworkTrapped(
      join(root, "trap-real-missing"),
      { WAFFLE_UPSTREAM_ARCHIVE_DIR: emptyDir },
      (logFile) => {
        assert.throws(
          () => ensureDawnSourceCache({ cacheDir: join(root, "dawn-real-missing") }),
          /Strict offline mode.*missing pinned dawn archive/,
        )
        assert.throws(
          () => ensureMesaSourceCache({ cacheDir: join(root, "mesa-real-missing") }),
          /Strict offline mode.*missing pinned mesa-wink archive/,
        )
        assert.equal(existsSync(logFile), false, "Network attempted on missing offline archive")
      },
    )

    const corruptDir = join(root, "corrupt")
    mkdirSync(corruptDir, { recursive: true })
    writeFileSync(join(corruptDir, `${sourcesLock.upstreams.mesaWink.archiveSha256}.tar.gz`), "bad")
    writeFileSync(join(corruptDir, `${sourcesLock.upstreams.dawn.archiveSha256}.tar.gz`), "bad")
    withNetworkTrapped(
      join(root, "trap-real-corrupt"),
      { WAFFLE_UPSTREAM_ARCHIVE_DIR: corruptDir },
      (logFile) => {
        assert.throws(
          () => ensureMesaSourceCache({ cacheDir: join(root, "mesa-real-corrupt") }),
          /Strict offline mode.*mesa-wink archive checksum mismatch/,
        )
        assert.throws(
          () => ensureDawnSourceCache({ cacheDir: join(root, "dawn-real-corrupt") }),
          /Strict offline mode.*dawn archive checksum mismatch/,
        )
        assert.equal(existsSync(logFile), false, "Network attempted on corrupt offline archive")
      },
    )
  })
}

function testBuildTintAndSysrootColdOfflineTrapsNetwork(): void {
  withTempDir("wink-cold-offline-", (root) => {
    const emptyArchiveDir = join(root, "empty-archives")
    const validSourcesDir = join(root, "valid-sources-no-sysroot")
    const corruptSysrootSourcesDir = join(root, "valid-sources-corrupt-sysroot")
    const coldSysrootRoot = join(root, "cold-sysroot")
    const coldSourceCache = join(root, "cold-sources")
    mkdirSync(emptyArchiveDir, { recursive: true })
    mkdirSync(validSourcesDir, { recursive: true })
    mkdirSync(corruptSysrootSourcesDir, { recursive: true })
    mkdirSync(coldSysrootRoot, { recursive: true })
    mkdirSync(coldSourceCache, { recursive: true })

    stageRealTintArchives(validSourcesDir)
    stageRealArchive(validSourcesDir, REAL_MESA_ARCHIVE)
    for (const file of readdirSync(validSourcesDir)) {
      copyFileSync(join(validSourcesDir, file), join(corruptSysrootSourcesDir, file))
    }
    const realPin = readWasiLibcPin(runtimePackageRoot)
    const cAssetName = realPin.sysroots[wasiTarget].asset
    const cxxAssetName = realPin.cxxSysroots[wasiTarget].asset
    writeFileSync(join(corruptSysrootSourcesDir, cAssetName), "corrupt-c-sysroot")

    let installerCalls = 0
    const spyInstaller: SysrootInstaller = () => {
      installerCalls += 1
      throw new Error("Installer must not start during failed offline preflight")
    }

    const coldBaseEnv = {
      WAFFLE_SYSROOT_ROOT: coldSysrootRoot,
      WAFFLE_WINK_SOURCE_CACHE: coldSourceCache,
      WAFFLE_WASI_LIBC_ARCHIVE: undefined,
      WAFFLE_WASI_CXX_ARCHIVE: undefined,
      WAFFLE_DEV_SYSROOT: undefined,
    }

    /* 1. Cold buildTint & buildWink fail on missing sources before any installer or network call. */
    withNetworkTrapped(
      join(root, "trap-build-tint"),
      { ...coldBaseEnv, WAFFLE_UPSTREAM_ARCHIVE_DIR: emptyArchiveDir },
      (logFile) => {
        assert.throws(
          () => buildTint(wasiTarget, { runInstaller: spyInstaller }),
          /Strict offline mode.*missing pinned dawn/,
        )
        assert.throws(
          () => buildWink(wasiTarget, { runInstaller: spyInstaller }),
          /Strict offline mode.*missing pinned mesa-wink/,
        )
        assert.equal(installerCalls, 0, "Installer started despite missing source archive")
        assert.equal(
          existsSync(logFile),
          false,
          "Network attempted during cold buildTint/buildWink",
        )
      },
    )

    /* 2. Valid source archives with missing or corrupt required sysroot fail BEFORE installer starts. */
    withNetworkTrapped(
      join(root, "trap-missing-sysroot"),
      { ...coldBaseEnv, WAFFLE_UPSTREAM_ARCHIVE_DIR: validSourcesDir },
      (logFile) => {
        assert.throws(
          () => buildTint(wasiTarget, { runInstaller: spyInstaller }),
          /Strict offline mode.*missing pinned wasi-libc/,
        )
        assert.throws(
          () => buildWink(wasiTarget, { runInstaller: spyInstaller }),
          /Strict offline mode.*missing pinned wasi-libc/,
        )
        assert.equal(installerCalls, 0, "Installer started despite missing required sysroot")
        assert.equal(existsSync(logFile), false, "Network attempted on missing sysroot")
      },
    )

    withNetworkTrapped(
      join(root, "trap-corrupt-sysroot"),
      { ...coldBaseEnv, WAFFLE_UPSTREAM_ARCHIVE_DIR: corruptSysrootSourcesDir },
      (logFile) => {
        assert.throws(
          () => buildTint(wasiTarget, { runInstaller: spyInstaller }),
          /Strict offline mode.*wasi-libc.*checksum mismatch/,
        )
        assert.throws(
          () => buildWink(wasiTarget, { runInstaller: spyInstaller }),
          /Strict offline mode.*wasi-libc.*checksum mismatch/,
        )
        assert.equal(installerCalls, 0, "Installer started despite corrupt required sysroot")
        assert.equal(existsSync(logFile), false, "Network attempted on corrupt sysroot")
      },
    )

    /* 3. Complete local sysroot archives resolve offline with SHA-256 verification and zero network. */
    const completeSysrootDir = join(root, "complete-sysroots")
    mkdirSync(completeSysrootDir, { recursive: true })
    const cBytes = new TextEncoder().encode("synthetic-c-sysroot-archive")
    const cxxBytes = new TextEncoder().encode("synthetic-cxx-sysroot-archive")
    const cPath = join(completeSysrootDir, cAssetName)
    const cxxPath = join(completeSysrootDir, cxxAssetName)
    writeFileSync(cPath, cBytes)
    writeFileSync(cxxPath, cxxBytes)

    const syntheticPin: WasiLibcPin = {
      ...realPin,
      sysroots: {
        ...realPin.sysroots,
        [wasiTarget]: {
          ...realPin.sysroots[wasiTarget],
          sha256: sha256Bytes(cBytes),
        },
      },
      cxxSysroots: {
        ...realPin.cxxSysroots,
        [wasiTarget]: {
          ...realPin.cxxSysroots[wasiTarget],
          sha256: sha256Bytes(cxxBytes),
        },
      },
    }

    withNetworkTrapped(
      join(root, "trap-sysroot-complete"),
      {
        WAFFLE_UPSTREAM_ARCHIVE_DIR: completeSysrootDir,
        WAFFLE_SYSROOT_ROOT: coldSysrootRoot,
        WAFFLE_WASI_LIBC_ARCHIVE: undefined,
        WAFFLE_WASI_CXX_ARCHIVE: undefined,
        WAFFLE_DEV_SYSROOT: undefined,
      },
      (logFile) => {
        const resolvedEnv = resolveOfflineSysrootEnv({
          target: wasiTarget,
          cpp: true,
          sysrootRoot: coldSysrootRoot,
          pin: syntheticPin,
        })
        assert.equal(resolvedEnv.WAFFLE_WASI_LIBC_ARCHIVE, cPath)
        assert.equal(resolvedEnv.WAFFLE_WASI_CXX_ARCHIVE, cxxPath)
        assert.equal(
          existsSync(logFile),
          false,
          "Network attempted during complete sysroot resolve",
        )
      },
    )

    /* 3. Corrupt C++ sysroot fails checksum verification before any network call. */
    writeFileSync(cxxPath, "corrupted-cxx-bytes")
    withNetworkTrapped(
      join(root, "trap-sysroot-corrupt"),
      {
        WAFFLE_UPSTREAM_ARCHIVE_DIR: completeSysrootDir,
        WAFFLE_SYSROOT_ROOT: coldSysrootRoot,
        WAFFLE_WASI_LIBC_ARCHIVE: undefined,
        WAFFLE_WASI_CXX_ARCHIVE: undefined,
        WAFFLE_DEV_SYSROOT: undefined,
      },
      (logFile) => {
        assert.throws(
          () =>
            resolveOfflineSysrootEnv({
              target: wasiTarget,
              cpp: true,
              sysrootRoot: coldSysrootRoot,
              pin: syntheticPin,
            }),
          /Strict offline mode.*wasi-cxx.*checksum mismatch/,
        )
        assert.equal(existsSync(logFile), false, "Network attempted on corrupt C++ sysroot")
      },
    )
  })
}

describe("Wink backend C unit suite (P1 #1, #2, #4 + bounds & direct surface)", () => {
  test(
    "compiles and passes wink_waffle.c with ASan/UBSan",
    () => runBackendCUnitSuite(false),
    SUBPROCESS_TEST_TIMEOUT_MS,
  )
  test(
    "compiles and passes threaded wink_waffle.c with ASan/UBSan",
    () => runBackendCUnitSuite(true),
    SUBPROCESS_TEST_TIMEOUT_MS,
  )
})

describe("Wink persistent WGSL cache file", () => {
  test(
    "loads, writes only after new misses, and replaces atomically (ASan/UBSan)",
    runWgslCacheCUnitSuite,
    SUBPROCESS_TEST_TIMEOUT_MS,
  )
})

describe("Wink mip centre C unit suite", () => {
  test(
    "reads, refuses and lets go of the draw (ASan/UBSan)",
    () => runMipCentreCUnitSuite(MIP_CENTRE_UNIT_FLAGS.SINGLE),
    SUBPROCESS_TEST_TIMEOUT_MS,
  )
  test(
    "waits once when several threads ask first (ASan/UBSan)",
    () => runMipCentreCUnitSuite(MIP_CENTRE_UNIT_FLAGS.THREADED),
    SUBPROCESS_TEST_TIMEOUT_MS,
  )
  test(
    "waits once when several threads ask first (TSan)",
    () => runMipCentreCUnitSuite(MIP_CENTRE_UNIT_FLAGS.RACES),
    SUBPROCESS_TEST_TIMEOUT_MS,
  )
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
    SUBPROCESS_TEST_TIMEOUT_MS,
  )
})

describe("Wink strict offline archive and sysroot enforcement", () => {
  beforeAll(prefetchRealArchives, REAL_ARCHIVE_PREFETCH_TIMEOUT_MS)
  test(
    "enforces WAFFLE_UPSTREAM_ARCHIVE_DIR using real checked-in Dawn, Abseil, SPIR-V, and Mesa pins",
    testWinkOfflineArchiveEnforcement,
    SUBPROCESS_TEST_TIMEOUT_MS,
  )
  test(
    "cold buildTint and sysroot resolution fail before network and verify local archives offline",
    testBuildTintAndSysrootColdOfflineTrapsNetwork,
    SUBPROCESS_TEST_TIMEOUT_MS,
  )
})

const DEMO_STRIP_TEST_TIMEOUT_MS = 240_000

function encodeSyntheticCustomSection(
  sectionName: string,
  payloadBytes: readonly number[],
): Uint8Array {
  const nameBytes = new TextEncoder().encode(sectionName)
  const sectionSize = 1 + nameBytes.byteLength + payloadBytes.length
  const out = new Uint8Array(2 + sectionSize)
  out[0] = 0
  out[1] = sectionSize
  out[2] = nameBytes.byteLength
  out.set(nameBytes, 3)
  out.set(payloadBytes, 3 + nameBytes.byteLength)
  return out
}

function buildSyntheticWasmWithCustomSections(sectionNames: readonly string[]): Uint8Array {
  const header = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
  const sections = sectionNames.map((sectionName) =>
    encodeSyntheticCustomSection(sectionName, [0x42]),
  )
  let total = header.byteLength
  for (const section of sections) {
    total += section.byteLength
  }
  const out = new Uint8Array(total)
  out.set(header, 0)
  let offset = header.byteLength
  for (const section of sections) {
    out.set(section, offset)
    offset += section.byteLength
  }
  return out
}

function testWasmCustomSectionParserDetectsForbiddenSections(): void {
  const dirtyWasm = buildSyntheticWasmWithCustomSections([
    "target_features",
    "name",
    ".debug_info",
    ".debug_line",
  ])
  const parsedDirty = parseWasmCustomSectionNames(dirtyWasm)
  assert.deepEqual(parsedDirty, ["target_features", "name", ".debug_info", ".debug_line"])
  assert.deepEqual(findForbiddenDebugOrNameSections(parsedDirty), [
    "name",
    ".debug_info",
    ".debug_line",
  ])

  const cleanWasm = buildSyntheticWasmWithCustomSections(["producers", "target_features"])
  const parsedClean = parseWasmCustomSectionNames(cleanWasm)
  assert.deepEqual(parsedClean, ["producers", "target_features"])
  assert.deepEqual(findForbiddenDebugOrNameSections(parsedClean), [])

  /* Reject a 5-byte u32 LEB128 whose fifth byte exceeds 0x0f (would silently wrap to 1). */
  const overflowLenWasm = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x00, 0x81, 0x80, 0x80, 0x80, 0x10, 0x00,
  ])
  assert.throws(
    () => parseWasmCustomSectionNames(overflowLenWasm),
    /Invalid u32 LEB128 varint/,
    "Expected overflowing fifth LEB128 byte to be rejected",
  )
}

async function testBuiltWinkDemosStripDebugAndNameSections(): Promise<void> {
  const demos = await buildWinkDemos()
  const lifecycleWasm = buildWinkLifecycleTestWasm(demos.wink, demos.sdk)
  const artifacts = [
    demos.gearsWasm,
    demos.sceneWasm,
    demos.smokeWasm,
    demos.blenderCapsWasm,
    demos.wgslCacheTestWasm,
    demos.wgslNamesTestWasm,
    demos.threadedTest.rawWasmPath,
    demos.threadedTest.preparedWasmPath,
    lifecycleWasm,
  ]
  for (const artifact of artifacts) {
    assertNoDebugOrNameCustomSections(artifact)
  }
}

describe("Wink smoke report per-pass identity and feature-change assertions", () => {
  test(
    "accepts matching per-pass identities with astc/etc2 disabled in pass 2",
    testSmokeReportAcceptsValidPasses,
  )
  test(
    "rejects unchanged feature flags or diverged failure identities",
    testSmokeReportRejectsDrift,
  )
  test("rejects a SwiftShader report without one of its skips", testSmokeReportRejectsMissingSkips)
  test("rejects every form of skip on hardware", testSmokeReportRejectsHardwareSkips)
  test(
    "rejects a missing, silent, doubled or extra device when no feature tells them apart",
    testSmokeReportRejectsBrokenDeviceSequence,
  )
})

describe("Wink built .wasm debug and custom:name stripping", () => {
  test(
    "custom section header parser flags name and .debug_* sections while allowing target_features",
    testWasmCustomSectionParserDetectsForbiddenSections,
  )
  test(
    "all built Wink demos strip name and .debug_* custom sections",
    testBuiltWinkDemosStripDebugAndNameSections,
    DEMO_STRIP_TEST_TIMEOUT_MS,
  )
})

describe("Tint SPIR-V reader strong atomic compare-exchange lowering", () => {
  test("rejects broken AST exit condition (|| mutated to &&)", () => {
    const mutated = EXPECTED_AST_WGSL.replace("||", "&&")
    assert.notEqual(mutated, EXPECTED_AST_WGSL)
    assert.throws(() => assertAstStrongCasWgsl(mutated))
  })
  test("rejects broken IR mismatch check (!= 5u mutated to != 9u)", () => {
    const mutated = EXPECTED_IR_WGSL.replace("!= 5u", "!= 9u")
    assert.notEqual(mutated, EXPECTED_IR_WGSL)
    assert.throws(() => assertIrStrongCasWgsl(mutated))
  })
  test(
    "both AST and IR readers emit .exchanged retry loops and handle spurious weak failures",
    runTintStrongCasUnitSuite,
    SUBPROCESS_TEST_TIMEOUT_MS,
  )
})

describe("Wink's SPIR-V translator", () => {
  test(
    "makes the builtin of an input named wink_primitive_index and of no other",
    runTintPrimitiveIndexUnitSuite,
    DEMO_STRIP_TEST_TIMEOUT_MS,
  )
})
