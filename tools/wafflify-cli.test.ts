import { describe, expect, test } from "bun:test"
import { execFileSync, spawn, spawnSync, type SpawnSyncReturns } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import { provisionVerifiedWafflify } from "../scripts/resolve-wafflify-cli.ts"
import { functionNames } from "./function-names.ts"
import {
  readCacheFileSafe,
  readCommittedSdkLock,
  sha256Hex,
  verifyRuntimeBeforeImport,
  writeCacheFileAtomic,
} from "./runtime-bootstrap.ts"
import {
  createPinnedWafflifyPreparation,
  resolvePinnedWafflifyCli,
  runProcessGroupAsync,
  usualForks,
  verifyAndLoadInstalledSdk,
  verifyWafflifyArchiveBytes,
  verifyWafflifyBinaryAbi,
  withNumberedForks,
} from "./wafflify-cli.ts"
import { killProcessGroup } from "./process-group.ts"
import { u32 } from "./program-symbols-fixture.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const SDK_CACHE_DIR = join(REPO_ROOT, ".waffle-cache", "sdk")
// The command runner's stock Preview 1 host needs Node: under Bun, node:wasi loses the guest's
// exit status, so the runner refuses memory-defining guests with this error and status.
const STOCK_HOST_UNAVAILABLE_ERROR = "StockHostUnavailableError"
const STOCK_HOST_UNAVAILABLE_STATUS = 126
const FAKE_ELF = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(128, 0)])

function encodeU32(value: number): number[] {
  const bytes: number[] = []
  let current = value >>> 0
  do {
    let byte = current & 0x7f
    current >>>= 7
    if (current !== 0) byte |= 0x80
    bytes.push(byte)
  } while (current !== 0)
  return bytes
}

function encodeName(text: string): number[] {
  const raw = Array.from(Buffer.from(text, "utf8"))
  return encodeU32(raw.length).concat(raw)
}

function wasmSection(id: number, payload: readonly number[]): number[] {
  return [id].concat(encodeU32(payload.length), payload)
}

function wasmBody(instructions: readonly number[]): number[] {
  const body = [0x00].concat(instructions, [0x0b])
  return encodeU32(body.length).concat(body)
}

// Minimal valid WASI Preview 1 module calling clock_time_get(0, 0, 0) (ordinary profile).
function minimalWasiClockGuest(): Uint8Array {
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...wasmSection(1, [0x02, 0x60, 0x03, 0x7f, 0x7e, 0x7f, 0x01, 0x7f, 0x60, 0x00, 0x00]),
    ...wasmSection(
      2,
      [0x01].concat(
        encodeName("wasi_snapshot_preview1"),
        encodeName("clock_time_get"),
        [0x00, 0x00],
      ),
    ),
    ...wasmSection(3, [0x01, 0x01]),
    ...wasmSection(5, [0x01, 0x01, 0x01].concat(encodeU32(4096))),
    ...wasmSection(
      7,
      [0x02].concat(encodeName("memory"), [0x02, 0x00], encodeName("_start"), [0x00, 0x01]),
    ),
    ...wasmSection(
      10,
      [0x01].concat(wasmBody([0x41, 0x00, 0x42, 0x00, 0x41, 0x00, 0x10, 0x00, 0x1a])),
    ),
  ])
}

// Minimal valid Wasm module with imported shared memory (selects supervised-thread profile).
function minimalSupervisedGuest(): Uint8Array {
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...wasmSection(1, [0x01, 0x60, 0x00, 0x00]),
    ...wasmSection(
      2,
      [0x01].concat(encodeName("env"), encodeName("memory"), [0x02, 0x03, 0x01, 0x04]),
    ),
    ...wasmSection(3, [0x01, 0x00]),
    ...wasmSection(
      7,
      [0x02].concat(encodeName("memory"), [0x02, 0x00], encodeName("_start"), [0x00, 0x00]),
    ),
    ...wasmSection(10, [0x01].concat(wasmBody([]))),
  ])
}

async function resolvePinnedOptimizer(
  sdk: Awaited<ReturnType<typeof verifyAndLoadInstalledSdk>>,
  scratchDir: string,
): Promise<string> {
  const expectedSha = sdk.tooling.programOptimizer.linuxX64Sha256
  const candidates = [
    process.env.WASM_OPT,
    "/work/cache/binaryen-version_133/binaryen-version_133/bin/wasm-opt",
  ]
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue
    if (sha256Hex(readFileSync(candidate)) === expectedSha) return candidate
  }
  const archiveName = sdk.tooling.programOptimizer.archive
  const archiveSha = sdk.tooling.programOptimizer.archiveSha256
  const archiveDir = join(SDK_CACHE_DIR, "archives")
  const cachedPath = join(archiveDir, `${archiveSha}-${archiveName}`)
  let archiveBytes = readCacheFileSafe(cachedPath)
  if (!archiveBytes) {
    const url = `https://github.com/WebAssembly/binaryen/releases/download/version_133/${archiveName}`
    const response = await sdk.tooling.releaseDownload(url, { expectedSha256: archiveSha })
    if (!response.ok) throw new Error(`Failed to download ${url}: HTTP ${response.status}`)
    archiveBytes = new Uint8Array(await response.arrayBuffer())
    writeCacheFileAtomic(archiveDir, `${archiveSha}-${archiveName}`, archiveBytes)
  }
  if (sha256Hex(archiveBytes) !== archiveSha) {
    throw new Error("Pinned Binaryen archive sha256 mismatch")
  }
  const archiveFile = join(scratchDir, archiveName)
  writeFileSync(archiveFile, archiveBytes)
  execFileSync("tar", ["-xzf", archiveFile, "-C", scratchDir, "binaryen-version_133/bin/wasm-opt"])
  const extracted = join(scratchDir, "binaryen-version_133", "bin", "wasm-opt")
  if (sha256Hex(readFileSync(extracted)) !== expectedSha) {
    throw new Error("Extracted wasm-opt sha256 mismatch")
  }
  return extracted
}

function runClockGuestWithRunner(
  runnerPath: string,
  wasmBytes: Uint8Array,
  engine: "node" | "bun",
): SpawnSyncReturns<string> {
  const scratch = mkdtempSync(join(tmpdir(), `waffle-clock-${engine}-`))
  try {
    const guestPath = join(scratch, "clock.wasm")
    writeFileSync(guestPath, wasmBytes)
    return spawnSync(
      engine,
      [runnerPath, "--clock-realtime-ns", "1700000000000000000", "--require-clock-read", guestPath],
      { encoding: "utf8", cwd: scratch },
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function assertNativeAndWasmParity(
  nativePrep: ReturnType<typeof createPinnedWafflifyPreparation>,
  wasmPrep: Awaited<
    ReturnType<
      Awaited<ReturnType<typeof verifyAndLoadInstalledSdk>>["tooling"]["loadWafflifyPreparation"]
    >
  >,
  expectedProfile: "ordinary" | "supervised-thread",
  guestBytes: Uint8Array,
): void {
  const nativeOut = nativePrep.prepare(guestBytes)
  const wasmOut = wasmPrep.prepare(guestBytes)
  expect(nativeOut.operation.receipt.profile).toBe(expectedProfile)
  expect(Buffer.compare(Buffer.from(nativeOut.bytes), Buffer.from(wasmOut.bytes))).toBe(0)
  expect(nativeOut.operation.receipt).toEqual(wasmOut.operation.receipt)
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForFileExists(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for readiness file "${path}"`)
}

// Descendant ignores SIGTERM and detaches stdio BEFORE publishing its own PID and ready file.
function writeTermIgnoringDescendantScript(
  scriptPath: string,
  pidFile: string,
  readyFile: string,
): void {
  const descendantCmd =
    'trap "" TERM; exec </dev/null >/dev/null 2>&1; echo "$$" > "$1.tmp"; mv "$1.tmp" "$1"; touch "$2"; exec sleep 30'
  writeFileSync(
    scriptPath,
    [
      "#!/usr/bin/env bash",
      `sh -c '${descendantCmd}' _ "${pidFile}" "${readyFile}" &`,
      "wait",
    ].join("\n") + "\n",
    { mode: 0o755 },
  )
}

function handleChildClose(
  exitCode: number | null,
  stderrChunks: readonly Buffer[],
  resolveChild: () => void,
  rejectChild: (error: Error) => void,
): void {
  if (exitCode === 0) {
    resolveChild()
    return
  }
  const stderr = Buffer.concat(stderrChunks).toString("utf8")
  rejectChild(new Error(`Writer exited ${String(exitCode)}: ${stderr}`))
}

function waitForChildExit(child: ReturnType<typeof spawn>, stderrChunks: Buffer[]): Promise<void> {
  return new Promise((resolveChild, rejectChild) => {
    child.on("error", rejectChild)
    child.on("close", (exitCode) => {
      handleChildClose(exitCode, stderrChunks, resolveChild, rejectChild)
    })
  })
}

type CoordinatedWriterHandle = {
  readonly child: ReturnType<typeof spawn>
  readonly exited: Promise<void>
}

function spawnCoordinatedCacheWriter(
  cacheDir: string,
  filename: string,
  content: string,
  readyMarkerPath: string,
  releasePath: string,
): CoordinatedWriterHandle {
  const bootstrapPath = resolve(REPO_ROOT, "tools", "runtime-bootstrap.ts")
  const markerTmp = `${readyMarkerPath}.tmp`
  const code = [
    `import { existsSync, renameSync, writeFileSync } from "node:fs";`,
    `import { writeCacheFileAtomic } from ${JSON.stringify(bootstrapPath)};`,
    `writeCacheFileAtomic(${JSON.stringify(cacheDir)}, ${JSON.stringify(filename)}, Buffer.from(${JSON.stringify(content)}), {`,
    `  beforeRename: (tempPath) => {`,
    `    writeFileSync(${JSON.stringify(markerTmp)}, tempPath, "utf8");`,
    `    renameSync(${JSON.stringify(markerTmp)}, ${JSON.stringify(readyMarkerPath)});`,
    `    const shared = new Int32Array(new SharedArrayBuffer(4));`,
    `    const deadline = Date.now() + 10_000;`,
    `    while (!existsSync(${JSON.stringify(releasePath)}) && Date.now() < deadline) { Atomics.wait(shared, 0, 0, 15); }`,
    `  },`,
    `});`,
  ].join("\n")
  const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "pipe"] })
  const stderrChunks: Buffer[] = []
  child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk))
  return { child, exited: waitForChildExit(child, stderrChunks) }
}

function populateSymlinkedParentCache(
  scratch: string,
  lock: ReturnType<typeof readCommittedSdkLock>,
  runtimeArchiveBytes: Uint8Array,
): string {
  const realSdkCache = join(scratch, "real-sdk-cache")
  const realArchives = join(realSdkCache, "archives")
  writeCacheFileAtomic(
    realArchives,
    `runtime-${lock.runtime.version}-${lock.runtime.sha256}.tgz`,
    runtimeArchiveBytes,
  )
  const wafflifyCachedName = `${lock.wafflify.sha256}-${lock.wafflify.filename}`
  const existingWafflify = join(SDK_CACHE_DIR, "archives", wafflifyCachedName)
  const wafflifyPayload = existsSync(existingWafflify)
    ? readFileSync(existingWafflify)
    : Buffer.from("placeholder")
  writeCacheFileAtomic(realArchives, wafflifyCachedName, wafflifyPayload)
  const linkedParent = join(scratch, "linked-sdk-cache")
  symlinkSync(realSdkCache, linkedParent)
  return linkedParent
}

function buildThrowingDisposeFixture(fakeBin: string) {
  return {
    resolveCli: async () => ({
      executablePath: fakeBin,
      binarySha256: sha256Hex(FAKE_ELF),
      archiveSha256: "0".repeat(64),
      archiveBytes: 128,
      dispose: () => {
        throw new Error("secondary dispose failure")
      },
    }),
    verifyAbi: async () => {
      throw new Error("primary abi failure")
    },
  }
}

function assertSyncLiveCancellation(
  sdk: Awaited<ReturnType<typeof verifyAndLoadInstalledSdk>>,
  scratch: string,
): void {
  const pidFile = join(scratch, "sync-cancel.pid")
  const readyFile = join(scratch, "sync-cancel.ready")
  const cancelFile = join(scratch, "sync-cancel.flag")
  const scriptPath = join(scratch, "sync-cancel.sh")
  writeTermIgnoringDescendantScript(scriptPath, pidFile, readyFile)
  const triggerChild = spawn(
    "bash",
    ["-c", `while [ ! -f "${readyFile}" ]; do sleep 0.02; done; touch "${cancelFile}"`],
    { stdio: "ignore" },
  )
  try {
    const cancelPrep = createPinnedWafflifyPreparation(scriptPath, sdk.tooling, {
      timeoutMs: 10_000,
      killGraceMs: 150,
      cancelFile,
    })
    expect(() => cancelPrep.prepare(minimalWasiClockGuest())).toThrow(/aborted/)
    const descendantPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10)
    expect(isPidAlive(descendantPid)).toBe(false)
  } finally {
    triggerChild.kill("SIGKILL")
  }
}

async function releaseAndAwaitWriters(
  releaseFile: string,
  writers: readonly CoordinatedWriterHandle[],
): Promise<void> {
  try {
    writeFileSync(releaseFile, "release\n")
  } catch {
    // Ignore if scratch already gone.
  }
  for (const writer of writers) {
    if (writer.child.exitCode === null) writer.child.kill("SIGKILL")
  }
  await Promise.allSettled(writers.map((writer) => writer.exited))
}

async function assertObservableAtomicOverlap(cacheDir: string, scratch: string): Promise<void> {
  const previousBytes = Buffer.from("previous-entry-bytes")
  const entryPath = writeCacheFileAtomic(cacheDir, "overlap.bin", previousBytes)
  const readyOne = join(scratch, "writer-1.ready")
  const readyTwo = join(scratch, "writer-2.ready")
  const releaseFile = join(scratch, "release.flag")
  const writers: CoordinatedWriterHandle[] = []

  try {
    const writerOne = spawnCoordinatedCacheWriter(
      cacheDir,
      "overlap.bin",
      "complete-payload-alpha",
      readyOne,
      releaseFile,
    )
    writers.push(writerOne)
    const writerTwo = spawnCoordinatedCacheWriter(
      cacheDir,
      "overlap.bin",
      "complete-payload-beta",
      readyTwo,
      releaseFile,
    )
    writers.push(writerTwo)

    await waitForFileExists(readyOne, 5_000)
    await waitForFileExists(readyTwo, 5_000)
    const tempOne = readFileSync(readyOne, "utf8").trim()
    const tempTwo = readFileSync(readyTwo, "utf8").trim()
    expect(tempOne).not.toBe(tempTwo)
    expect(existsSync(tempOne)).toBe(true)
    expect(existsSync(tempTwo)).toBe(true)
    expect(readFileSync(entryPath).equals(previousBytes)).toBe(true)

    writeFileSync(releaseFile, "go\n")
    await Promise.all([writerOne.exited, writerTwo.exited])

    const finalContent = readFileSync(entryPath, "utf8")
    expect(["complete-payload-alpha", "complete-payload-beta"]).toContain(finalContent)
    expect(readdirSync(cacheDir).filter((file) => file.endsWith(".tmp"))).toEqual([])
  } finally {
    await releaseAndAwaitWriters(releaseFile, writers)
  }
}

async function assertIncompleteTeardownSettlesWithoutClose(scratch: string): Promise<void> {
  const holdScript = join(scratch, "hold-stdout.sh")
  writeFileSync(holdScript, "#!/usr/bin/env bash\nsleep 30\n", { mode: 0o755 })
  let leakedPgid: number | undefined
  try {
    await expect(
      runProcessGroupAsync(holdScript, [], {
        timeoutMs: 120,
        killGraceMs: 50,
        reapGroup: async (pgid) => {
          leakedPgid = pgid
          return { reaped: false, pgid }
        },
      }),
    ).rejects.toThrow(/timed out[\s\S]*incomplete process-group teardown/)
    expect(leakedPgid).toBeDefined()
    expect(isPidAlive(leakedPgid!)).toBe(true)
  } finally {
    if (leakedPgid !== undefined) killProcessGroup(leakedPgid, "SIGKILL")
  }
}

function failBeforeRename(): void {
  throw new Error("simulated crash before rename")
}

function makeTestWafflifyArchive(
  sdk: Awaited<ReturnType<typeof verifyAndLoadInstalledSdk>>,
  entries: ReadonlyArray<{
    readonly path: string
    readonly bytes: Buffer
    readonly mode?: number
  }>,
): Buffer {
  return sdk.tooling.createDeterministicTarGz(
    entries.map((entry) => ({
      path: entry.path,
      bytes: entry.bytes,
      mode: entry.mode ?? 0o644,
    })),
  )
}

test("the programs with files of copies have a list of the functions they do it from", () => {
  for (const id of ["bash", "git"]) {
    const names = usualForks(id)
    expect(names).toContain("_start")
    expect(names).toEqual(Array.from(new Set(names)).toSorted())
  }
  expect(usualForks("dash")).toBeUndefined()
  expect(() => usualForks("bash", tmpdir())).toThrow(/usual-forks\.json/)
})

test("a list of usual forks can't name a function by a number that changes", () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-usual-forks-"))
  try {
    mkdirSync(join(root, "packages/bash"), { recursive: true })
    writeFileSync(join(root, "packages/bash/usual-forks.json"), '["_start", "add_1850"]')
    expect(() => usualForks("bash", root)).toThrow(/number that changes: add_1850/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a name in a list stands for every function that the source calls that", () => {
  const names = ["_start", "add", "add_1439", "add_1867", "add_file", "add_file_12", "cmd_add"]
  expect(withNumberedForks(["_start", "add"], names)).toEqual([
    "_start",
    "add",
    "add_1439",
    "add_1867",
  ])
})

test("reads the names of a program's functions", () => {
  const long = "n".repeat(300)
  const text = (value: string) => u32(value.length).concat(Array.from(Buffer.from(value)))
  const functions = [2, 0].concat(text("add"), [1], text(long))
  const section = text("name").concat([0, 2], text("m"), [1], u32(functions.length), functions)
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  const program = Uint8Array.from(header.concat([0], u32(section.length), section))
  expect(functionNames(program)).toEqual(["add", long])
  expect(() => functionNames(Uint8Array.from(header))).toThrow(/no names/)
})

describe("pre-import runtime verification, atomic cache, and Wafflify CLI resolver", () => {
  test("verifies runtime tarball, checkout confinement, and tooling entry binding before importing", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const verified = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    expect(verified.tarball.files.size).toBeGreaterThan(1000)
    expect(verified.inputs.version).toBe(lock.runtime.version)
    expect(verified.inputs.transformer.commit).toBe(lock.runtime.kernelCommit)

    await expect(
      verifyRuntimeBeforeImport(
        REPO_ROOT,
        { ...lock, runtime: { ...lock.runtime, bytes: 1 } },
        { archiveBytes: verified.tarball.archiveBytes },
      ),
    ).rejects.toThrow(/Runtime tarball length/)

    await expect(
      verifyRuntimeBeforeImport(
        REPO_ROOT,
        { ...lock, runtime: { ...lock.runtime, sha256: "0".repeat(64) } },
        { archiveBytes: verified.tarball.archiveBytes },
      ),
    ).rejects.toThrow(/Runtime tarball sha256/)

    await expect(
      verifyRuntimeBeforeImport(
        REPO_ROOT,
        { ...lock, runtime: { ...lock.runtime, kernelCommit: "0".repeat(40) } },
        { archiveBytes: verified.tarball.archiveBytes },
      ),
    ).rejects.toThrow(/Runtime tarball gitHead/)

    const scratch = mkdtempSync(join(tmpdir(), "waffle-bootstrap-checks-"))
    try {
      const checkout = join(scratch, "checkout")
      const installedDir = join(checkout, "node_modules", "@waffle-os", "runtime")
      mkdirSync(join(checkout, "node_modules", "@waffle-os"), { recursive: true })
      writeFileSync(join(checkout, "package.json"), readFileSync(join(REPO_ROOT, "package.json")))
      cpSync(verified.tarball.installedRoot, installedDir, { recursive: true })

      // 1. Mismatched tooling entry must fail BEFORE importing the sentinel file.
      const sentinelFlag = join(scratch, "sentinel-ran.txt")
      const sentinelEntry = join(scratch, "evil-tooling.mjs")
      writeFileSync(
        sentinelEntry,
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(sentinelFlag)}, "RAN"); export function runtimeBuildInputs() { return {}; }\n`,
      )
      await expect(
        verifyAndLoadInstalledSdk(checkout, lock, {
          archiveBytes: verified.tarball.archiveBytes,
          resolveToolingEntry: () => sentinelEntry,
        }),
      ).rejects.toThrow(/does not match verified checkout entry/)
      expect(existsSync(sentinelFlag)).toBe(false)

      // 2. Tampered installed file fails before import.
      writeFileSync(join(installedDir, "README.md"), "tampered\n")
      await expect(
        verifyRuntimeBeforeImport(checkout, lock, {
          archiveBytes: verified.tarball.archiveBytes,
        }),
      ).rejects.toThrow(/differs from verified tarball bytes/)

      // 3. External symlinked copy with byte-identical files must fail before import.
      const externalCopy = join(scratch, "external-runtime")
      cpSync(verified.tarball.installedRoot, externalCopy, { recursive: true })
      const externalCheckout = join(scratch, "external-checkout")
      mkdirSync(join(externalCheckout, "node_modules", "@waffle-os"), { recursive: true })
      writeFileSync(
        join(externalCheckout, "package.json"),
        readFileSync(join(REPO_ROOT, "package.json")),
      )
      symlinkSync(externalCopy, join(externalCheckout, "node_modules", "@waffle-os", "runtime"))
      await expect(
        verifyAndLoadInstalledSdk(externalCheckout, lock, {
          archiveBytes: verified.tarball.archiveBytes,
        }),
      ).rejects.toThrow(/escapes checkout node_modules/)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)

  test("rejects tampered wafflify archive length, sha256, extra members, and non-ELF binary", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const goodArchive = makeTestWafflifyArchive(sdk, [
      { path: "LICENSE", bytes: Buffer.from("MIT\n") },
      { path: "dependency-licenses.txt", bytes: Buffer.from("licenses\n") },
      { path: "wafflify", bytes: FAKE_ELF, mode: 0o755 },
    ])
    const goodLock = {
      ...lock,
      wafflify: {
        ...lock.wafflify,
        bytes: goodArchive.byteLength,
        sha256: sha256Hex(goodArchive),
      },
    }
    const members = verifyWafflifyArchiveBytes(goodArchive, goodLock, sdk.tooling)
    expect(members.size).toBe(3)

    expect(() =>
      verifyWafflifyArchiveBytes(
        goodArchive,
        { ...goodLock, wafflify: { ...goodLock.wafflify, bytes: goodArchive.byteLength + 1 } },
        sdk.tooling,
      ),
    ).toThrow(/archive size/)

    expect(() =>
      verifyWafflifyArchiveBytes(
        goodArchive,
        { ...goodLock, wafflify: { ...goodLock.wafflify, sha256: "f".repeat(64) } },
        sdk.tooling,
      ),
    ).toThrow(/archive sha256/)

    const extraMember = makeTestWafflifyArchive(sdk, [
      { path: "LICENSE", bytes: Buffer.from("MIT\n") },
      { path: "dependency-licenses.txt", bytes: Buffer.from("licenses\n") },
      { path: "extra.txt", bytes: Buffer.from("nope\n") },
      { path: "wafflify", bytes: FAKE_ELF, mode: 0o755 },
    ])
    expect(() =>
      verifyWafflifyArchiveBytes(
        extraMember,
        {
          ...lock,
          wafflify: {
            ...lock.wafflify,
            bytes: extraMember.byteLength,
            sha256: sha256Hex(extraMember),
          },
        },
        sdk.tooling,
      ),
    ).toThrow(/exact members/)

    const nonElf = makeTestWafflifyArchive(sdk, [
      { path: "LICENSE", bytes: Buffer.from("MIT\n") },
      { path: "dependency-licenses.txt", bytes: Buffer.from("licenses\n") },
      { path: "wafflify", bytes: Buffer.from("#!/bin/sh\necho hi\n".padEnd(80, " ")), mode: 0o755 },
    ])
    expect(() =>
      verifyWafflifyArchiveBytes(
        nonElf,
        {
          ...lock,
          wafflify: { ...lock.wafflify, bytes: nonElf.byteLength, sha256: sha256Hex(nonElf) },
        },
        sdk.tooling,
      ),
    ).toThrow(/not an ELF executable/)
  }, 60_000)

  test("publishes cache files atomically with observable overlap, handles interrupted writes, rejects symlinked parent caches on hits, and overwrites stale binaries", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const scratch = mkdtempSync(join(tmpdir(), "waffle-atomic-cache-"))
    try {
      const cacheDir = join(scratch, "cache")
      const originalPayload = Buffer.from("original-verified-bytes")
      const targetPath = writeCacheFileAtomic(cacheDir, "entry.bin", originalPayload)

      // Interrupted write before rename must preserve previous entry and clean temp files.
      expect(() =>
        writeCacheFileAtomic(cacheDir, "entry.bin", Buffer.from("partial-bad-bytes"), {
          beforeRename: failBeforeRename,
        }),
      ).toThrow(/simulated crash before rename/)
      expect(readFileSync(targetPath).equals(originalPayload)).toBe(true)
      expect(readdirSync(cacheDir)).toEqual(["entry.bin"])

      // Deterministically overlapping concurrent writers holding both .tmp files before rename.
      await assertObservableAtomicOverlap(cacheDir, scratch)

      // Symlinked parent cache directory must be rejected on BOTH writes AND cache hits.
      const linkedParent = populateSymlinkedParentCache(scratch, lock, sdk.tarball.archiveBytes)
      expect(() => writeCacheFileAtomic(linkedParent, "bad.bin", originalPayload)).toThrow(
        /symlinked path/,
      )
      await expect(
        verifyRuntimeBeforeImport(REPO_ROOT, lock, { cacheDir: linkedParent, skipNetwork: true }),
      ).rejects.toThrow(/symlinked path/)
      await expect(
        resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: linkedParent }),
      ).rejects.toThrow(/symlinked path/)

      // Stale exported CLI binary is atomically overwritten and verified.
      const outDir = join(scratch, "out-bin")
      mkdirSync(outDir, { recursive: true })
      const staleBinary = join(outDir, "wafflify")
      writeFileSync(staleBinary, "#!/bin/sh\necho STALE_BAD_BINARY >&2\nexit 99\n", {
        mode: 0o755,
      })
      const provisioned = await provisionVerifiedWafflify({
        repoRoot: REPO_ROOT,
        cacheDir: SDK_CACHE_DIR,
        outDir,
      })
      expect(provisioned.executablePath).toBe(staleBinary)
      expect(sha256Hex(readFileSync(staleBinary))).toBe(provisioned.binarySha256)
      expect(provisioned.abi.fork_profile).toBe("continuation")

      // Primary error must be preserved even if resolved.dispose() also throws.
      const fakeBin = join(scratch, "fake-wafflify")
      writeFileSync(fakeBin, FAKE_ELF, { mode: 0o755 })
      const throwingFixture = buildThrowingDisposeFixture(fakeBin)
      await expect(
        provisionVerifiedWafflify({
          cacheDir: SDK_CACHE_DIR,
          outDir: join(scratch, "preserve-out"),
          resolveCli: throwingFixture.resolveCli,
          verifyAbi: throwingFixture.verifyAbi,
        }),
      ).rejects.toThrow(/primary abi failure/)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)

  test("reaps TERM-ignoring stdio-closed descendants before returning on async and sync timeout or cancellation", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const scratch = mkdtempSync(join(tmpdir(), "waffle-pgroup-"))
    try {
      // 1. verifyWafflifyBinaryAbi timeout with descendant-published readiness & SIGTERM ignore.
      const asyncTimeoutPidFile = join(scratch, "async-timeout.pid")
      const asyncTimeoutReady = join(scratch, "async-timeout.ready")
      const asyncTimeoutScript = join(scratch, "async-timeout.sh")
      writeTermIgnoringDescendantScript(asyncTimeoutScript, asyncTimeoutPidFile, asyncTimeoutReady)
      await expect(
        verifyWafflifyBinaryAbi(asyncTimeoutScript, { timeoutMs: 300, killGraceMs: 150 }),
      ).rejects.toThrow(/timed out/)
      expect(existsSync(asyncTimeoutReady)).toBe(true)
      const asyncTimeoutPid = Number.parseInt(readFileSync(asyncTimeoutPidFile, "utf8").trim(), 10)
      expect(isPidAlive(asyncTimeoutPid)).toBe(false)

      // 2. verifyWafflifyBinaryAbi abort after descendant publishes PID and readiness.
      const asyncAbortPidFile = join(scratch, "async-abort.pid")
      const asyncAbortReady = join(scratch, "async-abort.ready")
      const asyncAbortScript = join(scratch, "async-abort.sh")
      writeTermIgnoringDescendantScript(asyncAbortScript, asyncAbortPidFile, asyncAbortReady)
      const controller = new AbortController()
      const abortRun = verifyWafflifyBinaryAbi(asyncAbortScript, {
        timeoutMs: 10_000,
        killGraceMs: 150,
        signal: controller.signal,
      })
      await waitForFileExists(asyncAbortReady, 3_000)
      controller.abort()
      await expect(abortRun).rejects.toThrow(/aborted/)
      const asyncAbortPid = Number.parseInt(readFileSync(asyncAbortPidFile, "utf8").trim(), 10)
      expect(isPidAlive(asyncAbortPid)).toBe(false)

      // 3. createPinnedWafflifyPreparation timeout with TERM-ignoring stdio-closed descendant.
      const syncTimeoutPidFile = join(scratch, "sync-timeout.pid")
      const syncTimeoutReady = join(scratch, "sync-timeout.ready")
      const syncTimeoutScript = join(scratch, "sync-timeout.sh")
      writeTermIgnoringDescendantScript(syncTimeoutScript, syncTimeoutPidFile, syncTimeoutReady)
      const timeoutPrep = createPinnedWafflifyPreparation(syncTimeoutScript, sdk.tooling, {
        timeoutMs: 300,
        killGraceMs: 150,
      })
      expect(() => timeoutPrep.prepare(minimalWasiClockGuest())).toThrow(/timed out/)
      expect(existsSync(syncTimeoutReady)).toBe(true)
      const syncTimeoutPid = Number.parseInt(readFileSync(syncTimeoutPidFile, "utf8").trim(), 10)
      expect(isPidAlive(syncTimeoutPid)).toBe(false)

      // 4. createPinnedWafflifyPreparation pre-aborted signal + live cancelFile cancellation.
      const preAbortedPrep = createPinnedWafflifyPreparation(syncTimeoutScript, sdk.tooling, {
        signal: AbortSignal.abort(),
      })
      expect(() => preAbortedPrep.prepare(minimalWasiClockGuest())).toThrow(/aborted/)
      assertSyncLiveCancellation(sdk, scratch)

      // 5. Incomplete teardown settles with both timeout and teardown reasons even if close never fires.
      await assertIncompleteTeardownSettlesWithoutClose(scratch)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)

  test("stages a guest outside the checkout with native/Wasm parity and executes staged output under Node while Bun refuses the stock host", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR })
    const isolatedDir = mkdtempSync(join(tmpdir(), "waffle-isolated-consumer-"))
    try {
      const abi = await verifyWafflifyBinaryAbi(resolved.executablePath)
      expect(abi.abi_revision).toBeGreaterThan(0)
      expect(abi.fork_profile).toBe("continuation")

      const ordinaryGuest = minimalWasiClockGuest()
      const supervisedGuest = minimalSupervisedGuest()
      const nativePrep = createPinnedWafflifyPreparation(resolved.executablePath, sdk.tooling, {
        expectedBinarySha256: resolved.binarySha256,
      })
      const wasmPrep = await sdk.tooling.loadWafflifyPreparation()
      assertNativeAndWasmParity(nativePrep, wasmPrep, "ordinary", ordinaryGuest)
      assertNativeAndWasmParity(nativePrep, wasmPrep, "supervised-thread", supervisedGuest)

      const optimizerExecutable = await resolvePinnedOptimizer(sdk, isolatedDir)
      const rawPath = join(isolatedDir, "clock-raw.wasm")
      const stagedPath = join(isolatedDir, "clock.wasm")
      writeFileSync(rawPath, ordinaryGuest)
      sdk.tooling.stageProgram(
        rawPath,
        stagedPath,
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        {
          optimizerExecutable,
          prepare: nativePrep,
          emitReferences: false,
        },
      )
      expect(existsSync(join(isolatedDir, "clock-prepared.ts"))).toBe(false)
      const stagedBytes = new Uint8Array(readFileSync(stagedPath))
      const derivation: unknown = JSON.parse(
        readFileSync(join(isolatedDir, "clock-program.json"), "utf8"),
      )
      const validated = sdk.tooling.validatePreparedProgram(derivation, stagedBytes)
      expect(validated.receipt.profile).toBe("ordinary")

      const gzBytes = gunzipSync(readFileSync(`${stagedPath}.gz`))
      const brBytes = brotliDecompressSync(readFileSync(`${stagedPath}.br`))
      expect(Buffer.compare(gzBytes, Buffer.from(stagedBytes))).toBe(0)
      expect(Buffer.compare(brBytes, Buffer.from(stagedBytes))).toBe(0)

      const runner = sdk.tooling.wasiCommandPath()
      expect(existsSync(runner)).toBe(true)
      const nodeRun = runClockGuestWithRunner(runner, stagedBytes, "node")
      expect(nodeRun.stderr).not.toContain(STOCK_HOST_UNAVAILABLE_ERROR)
      expect(nodeRun.status).toBe(0)
      const bunRun = runClockGuestWithRunner(runner, stagedBytes, "bun")
      expect(bunRun.stderr).toContain(STOCK_HOST_UNAVAILABLE_ERROR)
      expect(bunRun.status).toBe(STOCK_HOST_UNAVAILABLE_STATUS)
    } finally {
      resolved.dispose()
      rmSync(isolatedDir, { recursive: true, force: true })
    }
  }, 60_000)
})
