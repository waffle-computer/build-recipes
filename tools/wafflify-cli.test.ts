import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import { provisionVerifiedWafflify } from "../scripts/resolve-wafflify-cli.ts"
import {
  readCommittedSdkLock,
  sha256Hex,
  verifyRuntimeBeforeImport,
  writeCacheFileAtomic,
} from "./runtime-bootstrap.ts"
import {
  createPinnedWafflifyPreparation,
  resolvePinnedWafflifyCli,
  runProcessGroupAsync,
  verifyAndLoadInstalledSdk,
  verifyWafflifyArchiveBytes,
  verifyWafflifyBinaryAbi,
} from "./wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const SDK_CACHE_DIR = join(REPO_ROOT, ".waffle-cache", "sdk")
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
  let archiveBytes: Uint8Array
  if (existsSync(cachedPath)) {
    archiveBytes = new Uint8Array(readFileSync(cachedPath))
  } else {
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
): void {
  const scratch = mkdtempSync(join(tmpdir(), `waffle-clock-${engine}-`))
  try {
    const guestPath = join(scratch, "clock.wasm")
    writeFileSync(guestPath, wasmBytes)
    execFileSync(
      engine,
      [runnerPath, "--clock-realtime-ns", "1700000000000000000", "--require-clock-read", guestPath],
      { encoding: "utf8", cwd: scratch },
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return !isPidAlive(pid)
}

describe("pre-import runtime verification, atomic cache, and Wafflify CLI resolver", () => {
  test("verifies runtime tarball length, sha256, gitHead, and all installed files before importing tooling", async () => {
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

    const scratchCheckout = mkdtempSync(join(tmpdir(), "waffle-tampered-install-"))
    try {
      writeFileSync(
        join(scratchCheckout, "package.json"),
        readFileSync(join(REPO_ROOT, "package.json")),
      )
      const installedDir = join(scratchCheckout, "node_modules", "@waffle-os", "runtime")
      mkdirSync(join(scratchCheckout, "node_modules", "@waffle-os"), { recursive: true })
      cpSync(verified.tarball.installedRoot, installedDir, { recursive: true })
      writeFileSync(join(installedDir, "README.md"), "tampered\n")
      await expect(
        verifyRuntimeBeforeImport(scratchCheckout, lock, {
          archiveBytes: verified.tarball.archiveBytes,
        }),
      ).rejects.toThrow(/differs from verified tarball bytes/)
    } finally {
      rmSync(scratchCheckout, { recursive: true, force: true })
    }
  }, 60_000)

  test("rejects tampered wafflify archive length, sha256, extra members, and non-ELF binary", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const makeArchive = (
      entries: ReadonlyArray<{
        readonly path: string
        readonly bytes: Buffer
        readonly mode?: number
      }>,
    ) =>
      sdk.tooling.createDeterministicTarGz(
        entries.map((entry) => ({
          path: entry.path,
          bytes: entry.bytes,
          mode: entry.mode ?? 0o644,
        })),
      )

    const goodArchive = makeArchive([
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
    const members = await verifyWafflifyArchiveBytes(goodArchive, goodLock, sdk.tooling)
    expect(members.size).toBe(3)

    await expect(
      verifyWafflifyArchiveBytes(
        goodArchive,
        { ...goodLock, wafflify: { ...goodLock.wafflify, bytes: goodArchive.byteLength + 1 } },
        sdk.tooling,
      ),
    ).rejects.toThrow(/archive size/)

    await expect(
      verifyWafflifyArchiveBytes(
        goodArchive,
        { ...goodLock, wafflify: { ...goodLock.wafflify, sha256: "f".repeat(64) } },
        sdk.tooling,
      ),
    ).rejects.toThrow(/archive sha256/)

    const extraMember = makeArchive([
      { path: "LICENSE", bytes: Buffer.from("MIT\n") },
      { path: "dependency-licenses.txt", bytes: Buffer.from("licenses\n") },
      { path: "extra.txt", bytes: Buffer.from("nope\n") },
      { path: "wafflify", bytes: FAKE_ELF, mode: 0o755 },
    ])
    await expect(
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
    ).rejects.toThrow(/exact members/)

    const nonElf = makeArchive([
      { path: "LICENSE", bytes: Buffer.from("MIT\n") },
      { path: "dependency-licenses.txt", bytes: Buffer.from("licenses\n") },
      { path: "wafflify", bytes: Buffer.from("#!/bin/sh\necho hi\n".padEnd(80, " ")), mode: 0o755 },
    ])
    await expect(
      verifyWafflifyArchiveBytes(
        nonElf,
        {
          ...lock,
          wafflify: { ...lock.wafflify, bytes: nonElf.byteLength, sha256: sha256Hex(nonElf) },
        },
        sdk.tooling,
      ),
    ).rejects.toThrow(/not an ELF executable/)
  }, 60_000)

  test("publishes cache files atomically, rejects symlinked cache paths, and overwrites stale exported CLI binaries", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-atomic-cache-"))
    try {
      const cacheDir = join(scratch, "cache")
      const payload = Buffer.from("verified-bytes")
      const written = await Promise.all([
        Promise.resolve().then(() => writeCacheFileAtomic(cacheDir, "entry.bin", payload)),
        Promise.resolve().then(() => writeCacheFileAtomic(cacheDir, "entry.bin", payload)),
      ])
      expect(readFileSync(written[0]!).equals(payload)).toBe(true)

      const symlinkDir = join(scratch, "symlink-dir")
      symlinkSync(cacheDir, symlinkDir)
      expect(() => writeCacheFileAtomic(symlinkDir, "bad.bin", payload)).toThrow(/symlinked path/)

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
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)

  test("reaps child process groups including sleeping descendants on timeout and abort", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-pgroup-"))
    try {
      const pidFile = join(scratch, "descendant.pid")
      const scriptPath = join(scratch, "spawn-descendant.sh")
      writeFileSync(scriptPath, `#!/usr/bin/env bash\nsleep 30 &\necho $! > "${pidFile}"\nwait\n`, {
        mode: 0o755,
      })
      await expect(runProcessGroupAsync(scriptPath, [], { timeoutMs: 250 })).rejects.toThrow(
        /timed out/,
      )
      const timeoutPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10)
      expect(await waitForPidExit(timeoutPid, 3_000)).toBe(true)

      const abortPidFile = join(scratch, "abort-descendant.pid")
      const abortScript = join(scratch, "spawn-abort.sh")
      writeFileSync(
        abortScript,
        `#!/usr/bin/env bash\nsleep 30 &\necho $! > "${abortPidFile}"\nwait\n`,
        { mode: 0o755 },
      )
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 200)
      await expect(
        runProcessGroupAsync(abortScript, [], { timeoutMs: 5_000, signal: controller.signal }),
      ).rejects.toThrow(/aborted/)
      const abortPid = Number.parseInt(readFileSync(abortPidFile, "utf8").trim(), 10)
      expect(await waitForPidExit(abortPid, 3_000)).toBe(true)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 30_000)

  test("stages a guest outside the checkout with native/Wasm parity and executes staged output under Node and Bun", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const resolved = await resolvePinnedWafflifyCli(lock, { cacheDir: SDK_CACHE_DIR }, sdk.tooling)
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

      for (const [expectedProfile, guestBytes] of [
        ["ordinary", ordinaryGuest],
        ["supervised-thread", supervisedGuest],
      ] as const) {
        const nativeOut = nativePrep.prepare(guestBytes)
        const wasmOut = wasmPrep.prepare(guestBytes)
        expect(nativeOut.operation.receipt.profile).toBe(expectedProfile)
        expect(Buffer.compare(Buffer.from(nativeOut.bytes), Buffer.from(wasmOut.bytes))).toBe(0)
        expect(nativeOut.operation.receipt).toEqual(wasmOut.operation.receipt)
      }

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
      runClockGuestWithRunner(runner, stagedBytes, "node")
      runClockGuestWithRunner(runner, stagedBytes, "bun")
    } finally {
      resolved.dispose()
      rmSync(isolatedDir, { recursive: true, force: true })
    }
  }, 60_000)
})
