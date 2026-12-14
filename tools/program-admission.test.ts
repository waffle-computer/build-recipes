import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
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
import { gzipSync } from "node:zlib"
import { admitProgramArtifacts } from "./program-admission.ts"
import { wasiLibcNotices } from "./program-notices.ts"
import { PYTHON_CANONICAL_ARGV0, PYTHON_PRODUCER_SCHEMA } from "./python-descriptor.ts"
import {
  readCacheFileSafe,
  readCommittedSdkLock,
  sha256Hex,
  writeCacheFileAtomic,
} from "./runtime-bootstrap.ts"
import {
  createPinnedWafflifyPreparation,
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
} from "./wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const SDK_CACHE_DIR = join(REPO_ROOT, ".waffle-cache", "sdk")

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
  const archiveFile = join(scratchDir, archiveName)
  writeFileSync(archiveFile, archiveBytes)
  execFileSync("tar", ["-xzf", archiveFile, "-C", scratchDir, "binaryen-version_133/bin/wasm-opt"])
  return join(scratchDir, "binaryen-version_133", "bin", "wasm-opt")
}

function appendFunctionNameSection(
  wasmBytes: Uint8Array,
  funcIndex: number,
  funcName: string,
): Uint8Array {
  const entry = encodeU32(funcIndex).concat(encodeName(funcName))
  const subsectionBody = encodeU32(1).concat(entry)
  const subsection = [0x01].concat(encodeU32(subsectionBody.length), subsectionBody)
  const section = wasmSection(0, encodeName("name").concat(subsection))
  return Buffer.concat([Buffer.from(wasmBytes), Buffer.from(section)])
}

function minimalWasiClockGuestWithNames(): Uint8Array {
  return appendFunctionNameSection(minimalWasiClockGuest(), 1, "_start")
}

describe("raw-object program admission", () => {
  test("admits valid staged artifacts with companions, symbols, and wasi-libc notices and rejects negative cases", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR })
    const scratch = mkdtempSync(join(tmpdir(), "waffle-admit-test-"))
    try {
      const optimizerExecutable = await resolvePinnedOptimizer(sdk, scratch)
      const nativePrep = createPinnedWafflifyPreparation(resolved.executablePath, sdk.tooling, {
        expectedBinarySha256: resolved.binarySha256,
      })

      const pkgDir = join(scratch, "pkg")
      const distDir = join(pkgDir, "dist")
      mkdirSync(distDir, { recursive: true })
      const rawPath = join(scratch, "demo-raw.wasm")
      const stagedPath = join(distDir, "demo.wasm")
      writeFileSync(rawPath, minimalWasiClockGuestWithNames())
      sdk.tooling.stageProgram(
        rawPath,
        stagedPath,
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        {
          optimizerExecutable,
          prepare: nativePrep,
          emitReferences: false,
          emitSymbols: true,
        },
      )
      writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), wasiLibcNotices(), "utf8")
      writeFileSync(
        join(pkgDir, "package-artifacts.json"),
        JSON.stringify({
          files: [
            "dist/demo.wasm",
            "dist/demo-program.json",
            "dist/demo-symbols.json",
            "dist/THIRD_PARTY_NOTICES.txt",
          ],
        }),
      )

      const admitted = admitProgramArtifacts(pkgDir, {
        requireCompanions: true,
        requireWasiLibcNotice: true,
      })
      expect(admitted.programs.length).toBe(1)
      expect(admitted.programs[0]!.symbolsPath).toBe("dist/demo-symbols.json")
      expect(admitted.programs[0]!.companions.length).toBe(2)
      expect(admitted.wasiLibcNotices).toEqual(["dist/THIRD_PARTY_NOTICES.txt"])

      // Rejects unbound symbol sidecar on disk beside guest.
      writeFileSync(join(distDir, "rogue-symbols.json"), '{"names":[]}\n')
      expect(() => admitProgramArtifacts(pkgDir, { requireCompanions: true })).toThrow(
        /Program symbols are not declared/,
      )
      rmSync(join(distDir, "rogue-symbols.json"))

      // Rejects generated TypeScript reference in raw-object admission.
      expect(() =>
        admitProgramArtifacts(pkgDir, {
          files: ["dist/demo.wasm", "dist/demo-program.json", "dist/demo-prepared.ts"],
        }),
      ).toThrow(/Generated TypeScript reference/)

      // Rejects missing wasi-libc notice when required.
      expect(() =>
        admitProgramArtifacts(pkgDir, {
          files: ["dist/demo.wasm", "dist/demo-program.json", "dist/demo-symbols.json"],
          requireWasiLibcNotice: true,
        }),
      ).toThrow(/lacks the wasi-libc notice/)

      // Rejects tampered .gz companion and oversized companion bomb.
      const gzBackup = readFileSync(`${stagedPath}.gz`)
      writeFileSync(`${stagedPath}.gz`, gzipSync(Buffer.from("wrong-bytes")))
      expect(() => admitProgramArtifacts(pkgDir, { requireCompanions: true })).toThrow(
        /Program companion differs/,
      )
      writeFileSync(`${stagedPath}.gz`, gzipSync(Buffer.alloc(1024 * 1024, 0x41)))
      expect(() => admitProgramArtifacts(pkgDir, { requireCompanions: true })).toThrow()
      writeFileSync(`${stagedPath}.gz`, gzBackup)

      // Rejects retained Wasm name section.
      const wasmBackup = readFileSync(stagedPath)
      writeFileSync(stagedPath, appendFunctionNameSection(wasmBackup, 1, "_start"))
      expect(() => admitProgramArtifacts(pkgDir, { requireCompanions: false })).toThrow(
        /still contains a name section/,
      )
      writeFileSync(stagedPath, wasmBackup)

      // Rejects nonlocal path escape and symlinked asset.
      expect(() => admitProgramArtifacts(pkgDir, { files: ["../demo-raw.wasm"] })).toThrow(
        /Nonlocal package asset/,
      )
      const linked = join(distDir, "linked.txt")
      symlinkSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), linked)
      expect(() => admitProgramArtifacts(pkgDir, { files: ["dist/linked.txt"] })).toThrow(
        /symlinked path/,
      )
      rmSync(linked)

      // Rejects cyclic package dependencies.
      const depA = join(scratch, "dep-a")
      const depB = join(scratch, "dep-b")
      mkdirSync(depA, { recursive: true })
      mkdirSync(depB, { recursive: true })
      writeFileSync(
        join(depA, "package-artifacts.json"),
        JSON.stringify({ files: [], dependencies: ["dep-b"] }),
      )
      writeFileSync(
        join(depB, "package-artifacts.json"),
        JSON.stringify({ files: [], dependencies: ["dep-a"] }),
      )
      expect(() => admitProgramArtifacts(depA)).toThrow(/Cyclic family admission dependency/)

      // Rejects retired Python payloads and mismatched python-stdlib.tgz digests.
      const pyDir = join(scratch, "python")
      const pyAssets = join(pyDir, "assets")
      mkdirSync(pyAssets, { recursive: true })
      const stdlib = Buffer.from("fake-tgz-bytes")
      writeFileSync(join(pyAssets, "python-stdlib.tgz"), stdlib)
      writeFileSync(join(pyAssets, "python.wasm"), wasmBackup)
      writeFileSync(
        join(pyAssets, "python-program.json"),
        readFileSync(join(distDir, "demo-program.json")),
      )
      writeFileSync(
        join(pyAssets, "python-build.json"),
        JSON.stringify({
          schema: PYTHON_PRODUCER_SCHEMA,
          cpythonRevision: "a".repeat(40),
          argv0: PYTHON_CANONICAL_ARGV0,
          stdlib: {
            filename: "python-stdlib.tgz",
            cpythonRevision: "a".repeat(40),
            argv0: PYTHON_CANONICAL_ARGV0,
            compressedBytes: stdlib.byteLength,
            compressedSha256: "f".repeat(64),
            tarBytes: 1024,
            fileCount: 1,
            payloadBytes: 10,
          },
        }),
      )
      expect(() =>
        admitProgramArtifacts(pyDir, {
          files: [
            "assets/python.wasm",
            "assets/python-program.json",
            "assets/python-build.json",
            "assets/python-stdlib.tgz",
          ],
        }),
      ).toThrow(/sha256 disagrees/)
      writeFileSync(
        join(pyAssets, "python-build.json"),
        JSON.stringify({
          schema: PYTHON_PRODUCER_SCHEMA,
          cpythonRevision: "a".repeat(40),
          argv0: PYTHON_CANONICAL_ARGV0,
          stdlib: {
            filename: "python-stdlib.tgz",
            cpythonRevision: "a".repeat(40),
            argv0: PYTHON_CANONICAL_ARGV0,
            compressedBytes: stdlib.byteLength,
            compressedSha256: createHash("sha256").update(stdlib).digest("hex"),
            tarBytes: 1024,
            fileCount: 1,
            payloadBytes: 10,
          },
        }),
      )
      writeFileSync(join(pyAssets, "python-stdlib.json"), "{}\n")
      expect(() =>
        admitProgramArtifacts(pyDir, {
          files: [
            "assets/python.wasm",
            "assets/python-program.json",
            "assets/python-build.json",
            "assets/python-stdlib.tgz",
          ],
        }),
      ).toThrow(/Retired Python payload/)
    } finally {
      resolved.dispose()
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)
})
