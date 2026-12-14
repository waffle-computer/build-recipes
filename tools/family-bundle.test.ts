import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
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
import {
  FAMILY_BUNDLE_SCHEMA,
  verifyFamilyBundleDirectory,
  type FamilyBundleManifest,
  type FamilyBundlePublicFile,
} from "./family-bundle.ts"
import { admitProgramArtifacts } from "./program-admission.ts"
import { collectFamilySpdxClosure } from "./program-license-closure.ts"
import { wasiLibcNotices } from "./program-notices.ts"
import { expectedMediaTypeForFilename } from "./release-schema.ts"
import {
  readCacheFileSafe,
  readCommittedSdkLock,
  writeCacheFileAtomic,
} from "./runtime-bootstrap.ts"
import {
  createPinnedWafflifyPreparation,
  defaultSdkCacheDir,
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
} from "./wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const SAMPLE_COMMIT = "a".repeat(40)
const SAMPLE_TREE = "b".repeat(40)
const SAMPLE_LOCK_SHA = "c".repeat(64)

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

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

function minimalWasiGuest(): Uint8Array {
  return new Uint8Array(
    [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].concat(
      wasmSection(1, [0x02, 0x60, 0x03, 0x7f, 0x7e, 0x7f, 0x01, 0x7f, 0x60, 0x00, 0x00]),
      wasmSection(
        2,
        [0x01].concat(
          encodeName("wasi_snapshot_preview1"),
          encodeName("clock_time_get"),
          [0x00, 0x00],
        ),
      ),
      wasmSection(3, [0x01, 0x01]),
      wasmSection(5, [0x01, 0x01, 0x01].concat(encodeU32(4096))),
      wasmSection(
        7,
        [0x02].concat(encodeName("memory"), [0x02, 0x00], encodeName("_start"), [0x00, 0x01]),
      ),
      wasmSection(10, [0x01].concat(wasmBody([]))),
    ),
  )
}

async function resolvePinnedOptimizer(
  sdk: Awaited<ReturnType<typeof verifyAndLoadInstalledSdk>>,
  cacheDir: string,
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
  const archiveDir = join(cacheDir, "archives")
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

async function createValidGrepBundle(root: string): Promise<{
  readonly bundleDir: string
  readonly manifest: FamilyBundleManifest
}> {
  const lock = readCommittedSdkLock(REPO_ROOT)
  const cacheDir = defaultSdkCacheDir(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir })
  const cli = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir })
  const optimizerExecutable = await resolvePinnedOptimizer(sdk, cacheDir, root)
  const nativePrep = createPinnedWafflifyPreparation(cli.executablePath, sdk.tooling, {
    expectedBinarySha256: cli.binarySha256,
  })
  const bundleDir = join(root, "bundle")
  const publicDir = join(bundleDir, "public")
  const evidenceDir = join(bundleDir, "evidence")
  const rawWasmPath = join(root, "grep-raw.wasm")
  mkdirSync(publicDir, { recursive: true })
  mkdirSync(evidenceDir, { recursive: true })
  writeFileSync(rawWasmPath, minimalWasiGuest())

  try {
    sdk.tooling.stageProgram(
      rawWasmPath,
      join(publicDir, "grep.wasm"),
      { profile: sdk.tooling.VerificationMode.None },
      undefined,
      { optimizerExecutable, prepare: nativePrep, emitReferences: false },
    )
  } finally {
    cli.dispose()
  }

  writeFileSync(join(publicDir, "grep-NOTICES.txt"), `${wasiLibcNotices()}\n`)
  writeFileSync(join(publicDir, "grep-license-LICENSE.txt"), "MIT License\n")
  writeFileSync(join(publicDir, "grep-license-LICENSE.freebsd-grep.txt"), "BSD-2-Clause\n")

  const publicNames = [
    "grep.wasm",
    "grep.wasm.gz",
    "grep.wasm.br",
    "grep-program.json",
    "grep-NOTICES.txt",
    "grep-license-LICENSE.txt",
    "grep-license-LICENSE.freebsd-grep.txt",
  ] as const

  const admitted = admitProgramArtifacts(publicDir, {
    family: "grep",
    files: publicNames,
    requireCompanions: true,
    requireWasiLibcNotice: true,
  })
  const admittedGrep = admitted.programs[0]!
  const publicFiles: FamilyBundlePublicFile[] = publicNames
    .map((filename) => {
      const bytes = readFileSync(join(publicDir, filename))
      const mediaType = expectedMediaTypeForFilename(filename)
      if (!mediaType) throw new Error(`Missing media type for ${filename}`)
      return {
        logicalPath: filename,
        filename,
        bytes: bytes.byteLength,
        sha256: sha256Hex(bytes),
        mediaType,
      }
    })
    .toSorted((left, right) => left.filename.localeCompare(right.filename))

  const spdx = collectFamilySpdxClosure({
    family: "grep",
    packageName: "grep",
    packageVersion: "0.0.0",
    declaredSpdx: "MIT AND BSD-2-Clause",
    packageLicensePaths: ["grep-license-LICENSE.txt", "grep-license-LICENSE.freebsd-grep.txt"],
    admittedRoot: publicDir,
    artifacts: publicFiles.map((file) => ({
      path: file.filename,
      bytes: file.bytes,
      sha256: file.sha256,
    })),
    upstreams: [
      {
        name: "freebsd-grep",
        version: "14.2",
        declaredSpdx: "BSD-2-Clause",
        licenseTextPaths: ["grep-license-LICENSE.freebsd-grep.txt"],
      },
    ],
  })
  const spdxJson = `${JSON.stringify(spdx, null, 2)}\n`
  writeFileSync(join(evidenceDir, "spdx.json"), spdxJson)

  const manifest: FamilyBundleManifest = {
    schema: FAMILY_BUNDLE_SCHEMA,
    family: "grep",
    sourceDirectory: "packages/grep",
    sourceCommit: SAMPLE_COMMIT,
    sourceTree: SAMPLE_TREE,
    runId: "9001",
    runAttempt: "2",
    waffleHostInterface: lock.runtime.waffleHostInterface,
    sdkLockSha256: SAMPLE_LOCK_SHA,
    programs: [
      {
        id: "grep",
        target: "wasm32-wasip1",
        path: "/usr/bin/grep",
        aliases: ["/bin/grep", "/usr/bin/egrep"],
        wasm: "grep.wasm",
        gzip: "grep.wasm.gz",
        brotli: "grep.wasm.br",
        derivation: "grep-program.json",
        prepared: admittedGrep.prepared,
      },
    ],
    publicFiles,
    spdxSha256: sha256Hex(spdxJson),
    gates: [{ name: "grep:test:wasi", passed: true }],
  }
  writeFileSync(join(evidenceDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  return { bundleDir, manifest }
}

function cloneBundle(sourceDir: string, root: string, name: string): string {
  const copyDir = join(root, name)
  cpSync(sourceDir, copyDir, { recursive: true })
  return copyDir
}

describe("verifyFamilyBundleDirectory", () => {
  test("verifies a valid bundle and rejects tampered payloads, metadata drift, SPDX mismatches, and symlinks", async () => {
    const root = mkdtempSync(join(tmpdir(), "waffle-family-bundle-test-"))
    try {
      const { bundleDir, manifest } = await createValidGrepBundle(root)
      const verified = verifyFamilyBundleDirectory(bundleDir, "grep", {
        expectedSdkLockSha256: SAMPLE_LOCK_SHA,
        expectedWaffleHostInterface: manifest.waffleHostInterface,
        expectedRunId: "9001",
        expectedRunAttempt: "2",
        expectedSourceCommit: SAMPLE_COMMIT,
      })
      expect(verified.manifest.family).toBe("grep")
      expect(verified.manifest.programs.map((entry) => entry.id)).toEqual(["grep"])

      // Tampered public payload byte
      const tamperedWasm = cloneBundle(bundleDir, root, "tampered-wasm")
      const wasmPath = join(tamperedWasm, "public", "grep.wasm")
      const originalWasm = readFileSync(wasmPath)
      const mutated = Buffer.from(originalWasm)
      mutated[mutated.length - 1] = (mutated[mutated.length - 1]! ^ 0xff) & 0xff
      writeFileSync(wasmPath, mutated)
      expect(() => verifyFamilyBundleDirectory(tamperedWasm, "grep")).toThrow(/SHA-256 mismatch/)

      // Extra undeclared file in public/
      const extraPublic = cloneBundle(bundleDir, root, "extra-public")
      writeFileSync(join(extraPublic, "public", "grep.sizes.json"), "{}\n")
      expect(() => verifyFamilyBundleDirectory(extraPublic, "grep")).toThrow(
        /public\/ files differ/,
      )

      // Expected binding mismatches
      expect(() =>
        verifyFamilyBundleDirectory(bundleDir, "grep", { expectedSdkLockSha256: "d".repeat(64) }),
      ).toThrow(/sdkLockSha256/)
      expect(() =>
        verifyFamilyBundleDirectory(bundleDir, "grep", { expectedRunAttempt: "3" }),
      ).toThrow(/runAttempt/)
      expect(() =>
        verifyFamilyBundleDirectory(bundleDir, "grep", {
          expectedWaffleHostInterface: manifest.waffleHostInterface + 1,
        }),
      ).toThrow(/waffleHostInterface/)

      // Failing gate evidence
      const failedGate = cloneBundle(bundleDir, root, "failed-gate")
      const failedManifest = {
        ...manifest,
        gates: [{ name: "grep:test:wasi", passed: false }],
      }
      writeFileSync(join(failedGate, "evidence", "manifest.json"), JSON.stringify(failedManifest))
      expect(() => verifyFamilyBundleDirectory(failedGate, "grep")).toThrow(
        /failing or missing gate/,
      )

      // Duplicate JSON key in manifest
      const dupKey = cloneBundle(bundleDir, root, "dup-key")
      const rawManifest = readFileSync(join(dupKey, "evidence", "manifest.json"), "utf8")
      const dupManifest = rawManifest.replace(
        '"runId": "9001",',
        '"runId": "9001", "runId": "9001",',
      )
      writeFileSync(join(dupKey, "evidence", "manifest.json"), dupManifest)
      expect(() => verifyFamilyBundleDirectory(dupKey, "grep")).toThrow(/Duplicate JSON key/)

      // SPDX digest mismatch
      const spdxMismatch = cloneBundle(bundleDir, root, "spdx-mismatch")
      writeFileSync(join(spdxMismatch, "evidence", "spdx.json"), '{"family":"grep"}\n')
      expect(() => verifyFamilyBundleDirectory(spdxMismatch, "grep")).toThrow(/SPDX closure sha256/)

      // SPDX artifact drift even with updated spdxSha256
      const spdxDrift = cloneBundle(bundleDir, root, "spdx-drift")
      const spdxObj = JSON.parse(
        readFileSync(join(spdxDrift, "evidence", "spdx.json"), "utf8"),
      ) as {
        readonly artifacts: { sha256: string }[]
      }
      spdxObj.artifacts[0]!.sha256 = "0".repeat(64)
      const driftedSpdx = `${JSON.stringify(spdxObj, null, 2)}\n`
      writeFileSync(join(spdxDrift, "evidence", "spdx.json"), driftedSpdx)
      const updatedManifest = { ...manifest, spdxSha256: sha256Hex(driftedSpdx) }
      writeFileSync(join(spdxDrift, "evidence", "manifest.json"), JSON.stringify(updatedManifest))
      expect(() => verifyFamilyBundleDirectory(spdxDrift, "grep")).toThrow(/SPDX sha256 mismatch/)

      // Symlink inside public/
      const symlinkBundle = cloneBundle(bundleDir, root, "symlink-public")
      const noticePath = join(symlinkBundle, "public", "grep-NOTICES.txt")
      const targetPath = join(symlinkBundle, "real-notices.txt")
      writeFileSync(targetPath, readFileSync(noticePath))
      rmSync(noticePath)
      symlinkSync(targetPath, noticePath)
      expect(() => verifyFamilyBundleDirectory(symlinkBundle, "grep")).toThrow(/symlink/i)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
