import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { describe, test } from "bun:test"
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
import { readWasiLibcPin, wasiTarget, type WasiLibcPin } from "@waffle-os/runtime/tooling"
import {
  ensureAtomicPinnedSourceCache,
  isPinnedSourceCacheValid,
  packageRoot,
  resolveOfflineSysrootEnv,
  resolvePinnedSourceCache,
  runtimePackageRoot,
  sha256Bytes,
  SOURCE_PIN_MANIFEST_FILE,
  sourcesLock,
} from "../scripts/common.ts"
import {
  buildTint,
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

const NETWORK_TRAP_COMMANDS = ["curl", "gh", "git", "wget", "uv"] as const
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
      `#!/bin/sh\necho "${cmd} $*" >> ${JSON.stringify(logFile)}\nexit 99\n`,
    )
    chmodSync(scriptPath, 0o755)
  }
  return { binDir, logFile }
}

function withScopedEnv<T>(
  overrides: Readonly<Record<string, string | undefined>>,
  run: () => T,
): T {
  const saved = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key])
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
  try {
    return run()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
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

function createOfflineTarball(
  archiveDir: string,
  topDirName: string,
  markerFile: string,
  markerContent: string,
): string {
  const stageParent = mkdtempSync(join(archiveDir, ".tar-src-"))
  try {
    const topDir = join(stageParent, topDirName)
    const targetPath = join(topDir, markerFile)
    mkdirSync(join(targetPath, ".."), { recursive: true })
    writeFileSync(targetPath, markerContent)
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
    const mesaSha = createOfflineTarball(
      archiveDir,
      "mesa-wink-test",
      "meson.build",
      "project('m')\n",
    )
    const dawnSha = createOfflineTarball(archiveDir, "dawn-test", "CMakeLists.txt", "# dawn\n")
    const abseilSha = createOfflineTarball(
      archiveDir,
      "abseil-test",
      "absl/base/config.h",
      "// absl\n",
    )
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
      abseilCpp: {
        repository: "https://invalid.example.test/abseil-cpp.git",
        revision: sourcesLock.upstreams.abseilCpp.revision,
        archiveSha256: abseilSha,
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
    const mesaDir = withNetworkTrapped(
      join(root, "trap-complete-mesa"),
      { WAFFLE_UPSTREAM_ARCHIVE_DIR: archiveDir },
      (logFile) => {
        const dir = ensureMesaSourceCache({ cacheDir: join(root, "mesa-complete"), pin: mesaPin })
        assert.equal(existsSync(logFile), false, "Unexpected network call during Mesa offline load")
        return dir
      },
    )
    assert.ok(existsSync(join(mesaDir, "meson.build")))

    const dawnDir = withNetworkTrapped(
      join(root, "trap-complete-dawn"),
      { WAFFLE_UPSTREAM_ARCHIVE_DIR: archiveDir },
      (logFile) => {
        const dir = ensureDawnSourceCache({
          cacheDir: join(root, "dawn-complete"),
          upstreams: tintPins,
        })
        assert.equal(existsSync(logFile), false, "Unexpected network call during Dawn offline load")
        return dir
      },
    )
    assert.ok(existsSync(join(dawnDir, "CMakeLists.txt")))
    assert.ok(existsSync(join(dawnDir, "third_party/abseil-cpp/absl/base/config.h")))
    assert.ok(existsSync(join(dawnDir, "third_party/spirv-tools/src/tools.txt")))
    assert.ok(existsSync(join(dawnDir, "third_party/spirv-headers/src/headers.txt")))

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
    const coldSysrootRoot = join(root, "cold-sysroot")
    const coldSourceCache = join(root, "cold-sources")
    mkdirSync(emptyArchiveDir, { recursive: true })
    mkdirSync(coldSysrootRoot, { recursive: true })
    mkdirSync(coldSourceCache, { recursive: true })

    /* 1. Cold buildTint entry point fails before any sysroot or source network download. */
    withNetworkTrapped(
      join(root, "trap-build-tint"),
      {
        WAFFLE_UPSTREAM_ARCHIVE_DIR: emptyArchiveDir,
        WAFFLE_SYSROOT_ROOT: coldSysrootRoot,
        WAFFLE_WINK_SOURCE_CACHE: coldSourceCache,
        WAFFLE_WASI_LIBC_ARCHIVE: undefined,
        WAFFLE_WASI_CXX_ARCHIVE: undefined,
        WAFFLE_DEV_SYSROOT: undefined,
      },
      (logFile) => {
        assert.throws(() => buildTint(wasiTarget), /Strict offline mode.*missing pinned dawn/)
        assert.throws(
          () =>
            resolveOfflineSysrootEnv({
              target: wasiTarget,
              cpp: true,
              sysrootRoot: coldSysrootRoot,
            }),
          /Strict offline mode.*missing pinned wasi-libc/,
        )
        assert.equal(existsSync(logFile), false, "Network attempted during cold buildTint")
      },
    )

    /* 2. Complete local sysroot archives resolve offline with SHA-256 verification and zero network. */
    const completeSysrootDir = join(root, "complete-sysroots")
    mkdirSync(completeSysrootDir, { recursive: true })
    const realPin = readWasiLibcPin(runtimePackageRoot)
    const cBytes = new TextEncoder().encode("synthetic-c-sysroot-archive")
    const cxxBytes = new TextEncoder().encode("synthetic-cxx-sysroot-archive")
    const cAssetName = realPin.sysroots[wasiTarget].asset
    const cxxAssetName = realPin.cxxSysroots[wasiTarget].asset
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

describe("Wink strict offline archive and sysroot enforcement", () => {
  test(
    "enforces WAFFLE_UPSTREAM_ARCHIVE_DIR using real checked-in Dawn, Abseil, SPIR-V, and Mesa pins",
    testWinkOfflineArchiveEnforcement,
  )
  test(
    "cold buildTint and sysroot resolution fail before network and verify local archives offline",
    testBuildTintAndSysrootColdOfflineTrapsNetwork,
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
