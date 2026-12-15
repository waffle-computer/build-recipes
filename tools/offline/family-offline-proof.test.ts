import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { describe, expect, test } from "bun:test"
import { rawRoutesForFamily } from "../../scripts/build-family.ts"
import { readFamilyInventory } from "../family-spec.ts"
import { admitProgramArtifacts, type AdmittedFamilyResult } from "../program-admission.ts"
import type { PackageSpdxClosure } from "../program-license-closure.ts"
import { wasiLibcNotices } from "../program-notices.ts"
import type { PublicArtifactSummary } from "../program-source-archive.ts"
import { LICENSE_CATEGORY, LICENSE_POLICY } from "../program-spdx.ts"
import { CANONICAL_FAMILIES, expectedMediaTypeForFilename, FAMILY } from "../release-schema.ts"
import { readCommittedSdkLock, sha256Hex } from "../runtime-bootstrap.ts"
import type { WaffleSdkLock } from "../sdk-lock.ts"
import {
  defaultSdkCacheDir,
  verifyAndLoadInstalledSdk,
  type VerifiedInstalledSdk,
} from "../wafflify-cli.ts"
import {
  OFFLINE_REBUILD_ENV_VALUES,
  resolveRawWasmPathForProgram,
  verifyFamilyOfflineProof,
  type OfflineRawRebuildContext,
} from "./family-offline-proof.ts"
import { UPSTREAM_ARCHIVE_FAMILIES } from "./upstream-archives.ts"

const REPO_ROOT = resolve(import.meta.dirname, "../..")
const EVIDENCE_JSON_PATTERN = /\.(?:sizes|source)\.json$/

function minimalGuest(): Uint8Array {
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02,
    0x01, 0x00, 0x05, 0x05, 0x01, 0x01, 0x01, 0x80, 0x20, 0x07, 0x13, 0x02, 0x06, 0x6d, 0x65, 0x6d,
    0x6f, 0x72, 0x79, 0x02, 0x00, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, 0x0a, 0x04,
    0x01, 0x02, 0x00, 0x0b,
  ])
}

function resolveAvailableWasiLibcArchiveDir(): string {
  const sdkArchives = resolve(REPO_ROOT, ".waffle-cache", "sdk", "archives")
  if (existsSync(sdkArchives)) return sdkArchives
  return resolve(REPO_ROOT, ".waffle-cache", "wasi-libc", "archives")
}

function publicFilename(family: string, relPath: string): string {
  const base = basename(relPath)
  if (base === "THIRD_PARTY_NOTICES.txt" || base.endsWith(".NOTICES.txt")) {
    return `${family}-NOTICES.txt`
  }
  return base
}

function buildPublicAndSpdxForAdmitted(
  family: string,
  root: string,
  admittedFiles: readonly string[],
): { readonly publicArtifacts: PublicArtifactSummary[]; readonly spdx: PackageSpdxClosure } {
  const publicFiles = admittedFiles.filter((relPath) => !EVIDENCE_JSON_PATTERN.test(relPath))
  const publicArtifacts: PublicArtifactSummary[] = publicFiles.map((relPath) => {
    const filename = publicFilename(family, relPath)
    const bytes = readFileSync(resolve(root, relPath))
    const mediaType = expectedMediaTypeForFilename(filename)
    assert.ok(mediaType, `Unexpected public filename ${filename}`)
    return {
      path: filename,
      filename,
      bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      mediaType,
    }
  })
  const spdx: PackageSpdxClosure = {
    schema: "waffle-spdx-closure/1",
    policy: LICENSE_POLICY.PERMISSIVE,
    inBaseClosure: false,
    declaredSpdx: "MIT",
    selectedBranches: ["MIT"],
    effectiveSpdx: "MIT",
    category: LICENSE_CATEGORY.PERMISSIVE,
    licenseTexts: [{ path: "LICENSE", bytes: 4, sha256: sha256Hex(Buffer.from("MIT\n")) }],
    components: [
      {
        name: family,
        version: "0.0.0",
        role: "package",
        declaredSpdx: "MIT",
        selectedBranches: ["MIT"],
        effectiveSpdx: "MIT",
        category: LICENSE_CATEGORY.PERMISSIVE,
        licenseTexts: [{ path: "LICENSE", sha256: sha256Hex(Buffer.from("MIT\n")) }],
      },
    ],
    artifacts: publicArtifacts.map((item) => ({
      path: item.path,
      bytes: item.bytes,
      sha256: item.sha256,
      effectiveSpdx: "MIT",
      selectedBranches: ["MIT"],
      category: LICENSE_CATEGORY.PERMISSIVE,
      componentCount: 1,
    })),
  }
  return { publicArtifacts, spdx }
}

function stageFixtureWithNode(rawWasmPath: string, destWasmPath: string): void {
  const nodeExec = execFileSync("which", ["node"], { encoding: "utf8" }).trim()
  const replayScript = resolve(REPO_ROOT, "tools", "offline", "replay-stage-program.ts")
  const runtimeDir = resolve(REPO_ROOT, "node_modules", "@waffle-os", "runtime")
  const specPath = `${destWasmPath}.spec.json`
  writeFileSync(
    specPath,
    JSON.stringify({
      runtimeDir,
      programs: [
        {
          rawWasmPath,
          destWasmPath,
          verification: {},
          emitSymbols: false,
        },
      ],
    }),
  )
  try {
    execFileSync(nodeExec, [replayScript, specPath], { cwd: REPO_ROOT, stdio: "inherit" })
  } finally {
    rmSync(specPath, { force: true })
  }
}

async function assertArchiveAndCiFailuresClosed(params: {
  readonly scratch: string
  readonly rawWasm: string
  readonly emptyArchiveDir: string
  readonly emptyLibcDir: string
  readonly commit: string
  readonly lock: WaffleSdkLock
  readonly sdk: VerifiedInstalledSdk
  readonly spdx: PackageSpdxClosure
  readonly publicArtifacts: readonly PublicArtifactSummary[]
  readonly admitted: AdmittedFamilyResult
}): Promise<void> {
  for (const family of UPSTREAM_ARCHIVE_FAMILIES) {
    await assert.rejects(
      verifyFamilyOfflineProof({
        repoRoot: REPO_ROOT,
        family,
        packageRoot: params.scratch,
        sourceCommit: params.commit,
        lock: params.lock,
        sdk: params.sdk,
        spdx: params.spdx,
        publicArtifacts: params.publicArtifacts,
        admitted: params.admitted,
        rawRoutes: rawRoutesForFamily(family),
        wasiLibcArchiveDir: params.emptyLibcDir,
        upstreamArchiveDir: undefined,
      }),
      new RegExp(`Offline proof for ${family} requires WAFFLE_UPSTREAM_ARCHIVE_DIR`),
    )
    await assert.rejects(
      verifyFamilyOfflineProof({
        repoRoot: REPO_ROOT,
        family,
        packageRoot: params.scratch,
        sourceCommit: params.commit,
        lock: params.lock,
        sdk: params.sdk,
        spdx: params.spdx,
        publicArtifacts: params.publicArtifacts,
        admitted: params.admitted,
        rawRoutes: rawRoutesForFamily(family),
        wasiLibcArchiveDir: params.emptyLibcDir,
        upstreamArchiveDir: params.emptyArchiveDir,
      }),
      /Missing pre-downloaded .* archive in WAFFLE_UPSTREAM_ARCHIVE_DIR/,
    )
  }

  // Token-free CI must still fail closed when wasi-libc cache is missing on non-archive families.
  await assert.rejects(
    verifyFamilyOfflineProof({
      repoRoot: REPO_ROOT,
      family: FAMILY.AWK,
      packageRoot: params.scratch,
      sourceCommit: params.commit,
      lock: params.lock,
      sdk: params.sdk,
      spdx: params.spdx,
      publicArtifacts: params.publicArtifacts,
      admitted: params.admitted,
      rawRoutes: [{ routeId: "awk-onetrueawk-c", wasmPath: params.rawWasm }],
      wasiLibcArchiveDir: params.emptyLibcDir,
    }),
    /Missing pre-cached wasi-libc archive/,
  )
}

async function withGithubActionsEnv(fn: () => Promise<void>): Promise<void> {
  const prevGh = process.env.GITHUB_ACTIONS
  process.env.GITHUB_ACTIONS = "true"
  try {
    await fn()
  } finally {
    if (prevGh === undefined) delete process.env.GITHUB_ACTIONS
    else process.env.GITHUB_ACTIONS = prevGh
  }
}

function countVerifiedFamilyRoutes(family: (typeof CANONICAL_FAMILIES)[number]): number {
  const inventory = readFamilyInventory(REPO_ROOT, family)
  const rawRoutes = rawRoutesForFamily(family)
  const resolvedPaths = new Set<string>()
  for (const program of inventory.programs) {
    const wasmPath = resolveRawWasmPathForProgram(family, program.id, program.target, rawRoutes)
    expect(wasmPath.length).toBeGreaterThan(0)
    resolvedPaths.add(wasmPath)
  }
  expect(resolvedPaths.size).toBe(inventory.programs.length)
  return inventory.programs.length
}

async function runUpstreamArchiveFailureCheck(): Promise<void> {
  const lock = readCommittedSdkLock(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, {
    cacheDir: defaultSdkCacheDir(REPO_ROOT),
  })
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim()
  const scratch = mkdtempSync(join(tmpdir(), "waffle-offline-proof-upstream-"))
  try {
    const emptyArchiveDir = join(scratch, "empty-archives")
    const emptyLibcDir = join(scratch, "empty-libc")
    mkdirSync(emptyArchiveDir, { recursive: true })
    mkdirSync(emptyLibcDir, { recursive: true })
    const rawWasm = join(scratch, "awk.wasm")
    writeFileSync(rawWasm, minimalGuest())
    const distDir = join(scratch, "dist")
    mkdirSync(distDir, { recursive: true })
    stageFixtureWithNode(rawWasm, join(distDir, "awk.wasm"))
    writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), wasiLibcNotices())
    const admitted = admitProgramArtifacts(scratch, {
      family: FAMILY.AWK,
      requireCompanions: true,
      files: ["dist/awk.wasm", "dist/awk-program.json", "dist/THIRD_PARTY_NOTICES.txt"],
    })
    const { publicArtifacts, spdx } = buildPublicAndSpdxForAdmitted(
      FAMILY.AWK,
      scratch,
      admitted.files,
    )
    await withGithubActionsEnv(() =>
      assertArchiveAndCiFailuresClosed({
        scratch,
        rawWasm,
        emptyArchiveDir,
        emptyLibcDir,
        commit,
        lock,
        sdk,
        spdx,
        publicArtifacts,
        admitted,
      }),
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function runExactParityAndDriftChecks(): Promise<void> {
  const lock = readCommittedSdkLock(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, {
    cacheDir: defaultSdkCacheDir(REPO_ROOT),
  })
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim()
  const wasiLibcArchiveDir = resolveAvailableWasiLibcArchiveDir()
  const scratch = mkdtempSync(join(tmpdir(), "waffle-offline-proof-parity-"))
  try {
    const rawWasm = join(scratch, "awk.wasm")
    writeFileSync(rawWasm, minimalGuest())
    const distDir = join(scratch, "dist")
    const evidenceDir = join(scratch, "evidence")
    mkdirSync(distDir, { recursive: true })
    mkdirSync(evidenceDir, { recursive: true })
    stageFixtureWithNode(rawWasm, join(distDir, "awk.wasm"))
    const noticesText = wasiLibcNotices()
    const sizesJson = `${JSON.stringify({ schemaVersion: 1, strippedBytes: 42 })}\n`
    const lockBytes = readFileSync(resolve(REPO_ROOT, "packages/awk/sources.lock.json"))
    writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), noticesText)
    writeFileSync(join(distDir, "awk.sizes.json"), sizesJson)
    writeFileSync(join(distDir, "awk.source.json"), lockBytes)
    copyFileSync(join(distDir, "awk.sizes.json"), join(evidenceDir, "awk.sizes.json"))
    copyFileSync(join(distDir, "awk.source.json"), join(evidenceDir, "awk.source.json"))

    const admitted = admitProgramArtifacts(scratch, {
      family: FAMILY.AWK,
      requireCompanions: true,
      requireWasiLibcNotice: true,
      files: [
        "dist/awk.wasm",
        "dist/awk-program.json",
        "dist/awk.sizes.json",
        "dist/awk.source.json",
        "dist/THIRD_PARTY_NOTICES.txt",
      ],
    })
    const { publicArtifacts, spdx } = buildPublicAndSpdxForAdmitted(
      FAMILY.AWK,
      scratch,
      admitted.files,
    )
    const baseOptions = {
      repoRoot: REPO_ROOT,
      family: FAMILY.AWK,
      packageRoot: scratch,
      sourceCommit: commit,
      lock,
      sdk,
      spdx,
      publicArtifacts,
      admitted,
      rawRoutes: [{ routeId: "awk-onetrueawk-c", wasmPath: rawWasm }],
      evidenceDir,
      wasiLibcArchiveDir,
      verificationOverride: {},
    }

    // 1. Clean exact byte-for-byte replay including bound awk.sizes.json and awk.source.json.
    const ok = await verifyFamilyOfflineProof(baseOptions)
    expect(ok.replayedPrograms).toEqual(["awk"])
    expect(ok.verifiedOutputCount).toBe(admitted.files.length)

    // 2. Omitting a companion from replayed programs must fail (never masked by copying expectedDir).
    const firstProgram = admitted.programs[0]!
    const omittedProgramAdmitted = {
      ...admitted,
      programs: [
        {
          ...firstProgram,
          companions: firstProgram.companions.filter((item) => !item.path.endsWith(".gz")),
        },
      ],
    }
    await assert.rejects(
      verifyFamilyOfflineProof({ ...baseOptions, admitted: omittedProgramAdmitted }),
      /Reconstructed output directory files must match/,
    )

    // 3. 1-byte encoded gzip header drift (identical decoded wasm) must fail exact replay parity.
    const gzPath = join(distDir, "awk.wasm.gz")
    const originalGz = readFileSync(gzPath)
    const driftedGz = Buffer.from(originalGz)
    driftedGz[9] = driftedGz[9] === 0x03 ? 0x00 : 0x03 // gzip OS byte: same decompressed bytes!
    writeFileSync(gzPath, driftedGz)
    const driftedPublic = buildPublicAndSpdxForAdmitted(FAMILY.AWK, scratch, admitted.files)
    await assert.rejects(
      verifyFamilyOfflineProof({
        ...baseOptions,
        publicArtifacts: driftedPublic.publicArtifacts,
        spdx: driftedPublic.spdx,
      }),
      /Reconstructed sha256 mismatch for dist\/awk\.wasm\.gz/,
    )
    writeFileSync(gzPath, originalGz)

    // 4. Valid-JSON evidence drift after admission ({} replacing awk.sizes.json) must fail.
    writeFileSync(join(distDir, "awk.sizes.json"), "{}\n")
    await assert.rejects(
      verifyFamilyOfflineProof(baseOptions),
      /Evidence byte length drifted since admission for dist\/awk\.sizes\.json/,
    )
    writeFileSync(join(distDir, "awk.sizes.json"), sizesJson)

    // 5. Omitted evidence file in bundle evidenceDir must fail.
    rmSync(join(evidenceDir, "awk.sizes.json"))
    await assert.rejects(
      verifyFamilyOfflineProof(baseOptions),
      /Bundled evidence directory missing admitted evidence file awk\.sizes\.json/,
    )
    copyFileSync(join(distDir, "awk.sizes.json"), join(evidenceDir, "awk.sizes.json"))

    // 6. Forged valid-JSON *.source.json (even admitted as {}) must fail against hydrated sources.lock.json.
    writeFileSync(join(distDir, "awk.source.json"), "{}\n")
    writeFileSync(join(evidenceDir, "awk.source.json"), "{}\n")
    const forgedSourceAdmitted = admitProgramArtifacts(scratch, {
      family: FAMILY.AWK,
      requireCompanions: true,
      requireWasiLibcNotice: true,
      files: [
        "dist/awk.wasm",
        "dist/awk-program.json",
        "dist/awk.sizes.json",
        "dist/awk.source.json",
        "dist/THIRD_PARTY_NOTICES.txt",
      ],
    })
    await assert.rejects(
      verifyFamilyOfflineProof({ ...baseOptions, admitted: forgedSourceAdmitted }),
      /Source evidence dist\/awk\.source\.json differs from hydrated packages\/awk\/sources\.lock\.json/,
    )
    writeFileSync(join(distDir, "awk.source.json"), lockBytes)
    copyFileSync(join(distDir, "awk.source.json"), join(evidenceDir, "awk.source.json"))

    // 7. Pass-through notice drift against admitted publicArtifacts must fail.
    writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), `${noticesText}\n# drifted\n`)
    await assert.rejects(
      verifyFamilyOfflineProof(baseOptions),
      /Public artifact byte length mismatch for awk-NOTICES\.txt/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function assertOfflineRebuildContext(context: OfflineRawRebuildContext): void {
  expect(context.family).toBe(FAMILY.AWK)
  expect(context.hydratedRoot).not.toBe(REPO_ROOT)
  expect(existsSync(join(context.packageRoot, "sources.lock.json"))).toBe(true)
  expect(existsSync(join(context.packageRoot, "dist"))).toBe(false)
  expect(context.sysroots.has("wasm32-wasip1")).toBe(true)
  expect(context.upstreamArchiveDir).toBeUndefined()
  expect(context.programs).toEqual([
    { programId: "awk", routeId: "awk-onetrueawk-c", target: "wasm32-wasip1" },
  ])
  expect(context.env.WAFFLE_OFFLINE).toBe(OFFLINE_REBUILD_ENV_VALUES.WAFFLE_OFFLINE)
  expect(context.env.CARGO_NET_OFFLINE).toBe(OFFLINE_REBUILD_ENV_VALUES.CARGO_NET_OFFLINE)
  expect(context.env.npm_config_offline).toBe(OFFLINE_REBUILD_ENV_VALUES.NPM_CONFIG_OFFLINE)
  expect(context.env.GITHUB_TOKEN).toBeUndefined()
  expect(context.env.GH_TOKEN).toBeUndefined()
  expect(process.env.WAFFLE_OFFLINE).toBe(OFFLINE_REBUILD_ENV_VALUES.WAFFLE_OFFLINE)
  assert.throws(
    () => globalThis.fetch("https://example.invalid/should-not-fetch"),
    /Offline raw rebuild refused network fetch/,
  )
}

async function runOfflineRawRebuildChecks(): Promise<void> {
  const lock = readCommittedSdkLock(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, {
    cacheDir: defaultSdkCacheDir(REPO_ROOT),
  })
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim()
  const wasiLibcArchiveDir = resolveAvailableWasiLibcArchiveDir()
  const scratch = mkdtempSync(join(tmpdir(), "waffle-offline-proof-rebuild-"))
  try {
    const rawBytes = minimalGuest()
    const expectedRawSha = sha256Hex(rawBytes)
    const rawWasm = join(scratch, "checkout-awk.wasm")
    writeFileSync(rawWasm, rawBytes)

    const distDir = join(scratch, "dist")
    const evidenceDir = join(scratch, "evidence")
    const warmCacheDir = join(scratch, "warm-staged-cache")
    mkdirSync(distDir, { recursive: true })
    mkdirSync(evidenceDir, { recursive: true })
    mkdirSync(warmCacheDir, { recursive: true })

    stageFixtureWithNode(rawWasm, join(distDir, "awk.wasm"))
    copyFileSync(join(distDir, "awk.wasm"), join(warmCacheDir, "awk.wasm"))
    copyFileSync(join(distDir, "awk-program.json"), join(warmCacheDir, "awk-program.json"))

    const noticesText = wasiLibcNotices()
    const sizesJson = `${JSON.stringify({ schemaVersion: 1, strippedBytes: 42 })}\n`
    const lockBytes = readFileSync(resolve(REPO_ROOT, "packages/awk/sources.lock.json"))
    writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), noticesText)
    writeFileSync(join(distDir, "awk.sizes.json"), sizesJson)
    writeFileSync(join(distDir, "awk.source.json"), lockBytes)
    copyFileSync(join(distDir, "awk.sizes.json"), join(evidenceDir, "awk.sizes.json"))
    copyFileSync(join(distDir, "awk.source.json"), join(evidenceDir, "awk.source.json"))

    const admitted = admitProgramArtifacts(scratch, {
      family: FAMILY.AWK,
      requireCompanions: true,
      requireWasiLibcNotice: true,
      files: [
        "dist/awk.wasm",
        "dist/awk-program.json",
        "dist/awk.sizes.json",
        "dist/awk.source.json",
        "dist/THIRD_PARTY_NOTICES.txt",
      ],
    })
    const { publicArtifacts, spdx } = buildPublicAndSpdxForAdmitted(
      FAMILY.AWK,
      scratch,
      admitted.files,
    )
    const baseOptions = {
      repoRoot: REPO_ROOT,
      family: FAMILY.AWK,
      packageRoot: scratch,
      sourceCommit: commit,
      lock,
      sdk,
      spdx,
      publicArtifacts,
      admitted,
      evidenceDir,
      wasiLibcArchiveDir,
      verificationOverride: {},
    }

    // 1. Delete the checkout's raw Wasm path completely; rebuildRaw must rebuild from the hydrated
    //    source tree, verify raw digest, and feed rebuilt bytes into staging parity without reading checkout raw Wasm.
    rmSync(rawWasm)
    expect(existsSync(rawWasm)).toBe(false)
    const rebuiltOk = await verifyFamilyOfflineProof({
      ...baseOptions,
      rawRoutes: [
        {
          routeId: "awk-onetrueawk-c",
          wasmPath: rawWasm,
          expectedSha256: expectedRawSha,
          expectedBytes: rawBytes.byteLength,
        },
      ],
      rebuildRaw: (context) => {
        assertOfflineRebuildContext(context)
        const archivedLock = readFileSync(join(context.packageRoot, "sources.lock.json"))
        expect(sha256Hex(archivedLock)).toBe(sha256Hex(lockBytes))
        const rebuiltPath = join(context.outputDir, "awk.wasm")
        writeFileSync(rebuiltPath, rawBytes)
        return [{ routeId: "awk-onetrueawk-c", wasmPath: rebuiltPath }]
      },
    })
    expect(existsSync(rawWasm)).toBe(false)
    expect(rebuiltOk.replayedPrograms).toEqual(["awk"])
    expect(rebuiltOk.rebuiltRawPrograms).toEqual([
      {
        programId: "awk",
        routeId: "awk-onetrueawk-c",
        target: "wasm32-wasip1",
        bytes: rawBytes.byteLength,
        sha256: expectedRawSha,
      },
    ])
    expect(rebuiltOk.verifiedOutputCount).toBe(admitted.files.length)

    // Restore checkout raw Wasm + warm staged cache + an unarchived checkout source file.
    writeFileSync(rawWasm, rawBytes)
    const unarchivedSourceName = "required-unarchived-input.c"
    writeFileSync(join(scratch, unarchivedSourceName), "int main(void) { return 0; }\n")
    expect(existsSync(join(warmCacheDir, "awk.wasm"))).toBe(true)
    expect(existsSync(rawWasm)).toBe(true)

    const checkoutRoutes = [{ routeId: "awk-onetrueawk-c", wasmPath: rawWasm }]

    // 2. Returning the checkout raw path or symlinking to it must fail containment checks.
    await assert.rejects(
      verifyFamilyOfflineProof({
        ...baseOptions,
        rawRoutes: checkoutRoutes,
        rebuildRaw: () => [{ routeId: "awk-onetrueawk-c", wasmPath: rawWasm }],
      }),
      /must reside inside the hydrated archive or offline output directory/,
    )
    await assert.rejects(
      verifyFamilyOfflineProof({
        ...baseOptions,
        rawRoutes: checkoutRoutes,
        rebuildRaw: (context) => {
          const linkPath = join(context.outputDir, "awk.wasm")
          symlinkSync(rawWasm, linkPath)
          return [{ routeId: "awk-onetrueawk-c", wasmPath: linkPath }]
        },
      }),
      /must not be a symlink/,
    )

    // 3. When a required archived source input is missing from the hydrated tree, offline proof MUST fail
    //    even though the warm staged cache, checkout dist/, and checkout raw Wasm are all present.
    await assert.rejects(
      verifyFamilyOfflineProof({
        ...baseOptions,
        rawRoutes: checkoutRoutes,
        rebuildRaw: (context) => {
          const archivedInput = join(context.packageRoot, unarchivedSourceName)
          assert.ok(
            existsSync(archivedInput),
            `Missing required archived source input: ${unarchivedSourceName}`,
          )
          const rebuiltPath = join(context.outputDir, "awk.wasm")
          writeFileSync(rebuiltPath, rawBytes)
          return [{ routeId: "awk-onetrueawk-c", wasmPath: rebuiltPath }]
        },
      }),
      /Missing required archived source input: required-unarchived-input\.c/,
    )

    // 4. Diverged rebuilt raw bytes (same length 1-byte mutation and length change) must fail clearly.
    const sameLengthMutated = Uint8Array.from(rawBytes)
    sameLengthMutated[sameLengthMutated.byteLength - 1] =
      (sameLengthMutated[sameLengthMutated.byteLength - 1]! ^ 0x01) & 0xff
    await assert.rejects(
      verifyFamilyOfflineProof({
        ...baseOptions,
        rawRoutes: checkoutRoutes,
        rebuildRaw: (context) => {
          const rebuiltPath = join(context.outputDir, "awk.wasm")
          writeFileSync(rebuiltPath, sameLengthMutated)
          return [{ routeId: "awk-onetrueawk-c", wasmPath: rebuiltPath }]
        },
      }),
      /Rebuilt raw Wasm sha256 mismatch for awk\/awk/,
    )

    const longerMutated = new Uint8Array(rawBytes.byteLength + 1)
    longerMutated.set(rawBytes, 0)
    await assert.rejects(
      verifyFamilyOfflineProof({
        ...baseOptions,
        rawRoutes: checkoutRoutes,
        rebuildRaw: (context) => {
          const rebuiltPath = join(context.outputDir, "awk.wasm")
          writeFileSync(rebuiltPath, longerMutated)
          return [{ routeId: "awk-onetrueawk-c", wasmPath: rebuiltPath }]
        },
      }),
      /Rebuilt raw Wasm byte length mismatch for awk\/awk/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

describe("verifyFamilyOfflineProof", () => {
  test("only resolves Git through the threaded raw link", () => {
    const routes = rawRoutesForFamily(FAMILY.GIT_WASI)
    expect(
      resolveRawWasmPathForProgram(FAMILY.GIT_WASI, "git", "wasm32-wasip1-threads", routes),
    ).toEndWith("/wasm32-wasip1-threads/release/git.wasm")
    expect(() =>
      resolveRawWasmPathForProgram(FAMILY.GIT_WASI, "git", "wasm32-wasip1", routes),
    ).toThrow(/Missing linked route/)
  })

  test("resolves all 44 canonical program raw routes across all 11 families", () => {
    let totalPrograms = 0
    for (const family of CANONICAL_FAMILIES) {
      totalPrograms += countVerifiedFamilyRoutes(family)
    }
    expect(totalPrograms).toBe(44)
  })

  test(
    "rejects missing upstream archives for all archive-backed families before reading libc cache",
    runUpstreamArchiveFailureCheck,
    60_000,
  )

  test(
    "verifies exact byte parity on Node replay and rejects gzip drift, omitted outputs, and evidence drift",
    runExactParityAndDriftChecks,
    90_000,
  )

  test(
    "rebuilds raw Wasm strictly from hydrated archived sources and rejects missing inputs, checkout leaks, and raw digest drift",
    runOfflineRawRebuildChecks,
    90_000,
  )
})
