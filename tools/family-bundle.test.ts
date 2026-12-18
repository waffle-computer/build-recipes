import { describe, expect, setDefaultTimeout, test } from "bun:test"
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
  assertSafeBundleTargetDirectory,
  publishStagedBundleDirectory,
} from "../scripts/build-family.ts"
import {
  FAMILY_BUNDLE_SCHEMA,
  verifyFamilyBundleDirectory,
  type FamilyBundleManifest,
  type FamilyBundlePublicFile,
} from "./family-bundle.ts"
import {
  browserHelpers,
  FAMILY_LICENSE_METADATA,
  requiredColdEvidencePathsForFamily,
  deriveUpstreamsFromSourceLock,
  QUALIFICATION_MODE,
  readFamilyInventory,
  requiredGatesForFamily,
  type OnboardedFamily,
} from "./family-spec.ts"
import { stageThreadedForkFixture } from "./threads/threaded-fork-fixture.ts"
import { computeFamilyInputDigest } from "./staged-cache/program-key.ts"
import { admitProgramArtifacts } from "./program-admission.ts"
import { collectFamilySpdxClosure, SPDX_COMPONENT_ROLE } from "./program-license-closure.ts"
import { wasiLibcNotices } from "./notices/library-notices.ts"
import { expectedMediaTypeForFilename, WASI_TARGETS } from "./release-schema.ts"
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

/** The tests run the Wasm optimizer, which can take seconds on a busy machine. */
setDefaultTimeout(60_000)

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

async function createValidBundle(
  root: string,
  family: Extract<OnboardedFamily, "grep" | "diffutils" | "git-wasi">,
): Promise<{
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
  const bundleDir = join(root, `bundle-${family}`)
  const publicDir = join(bundleDir, "public")
  const evidenceDir = join(bundleDir, "evidence")
  const rawWasmPath = join(root, `${family}-raw.wasm`)
  mkdirSync(publicDir, { recursive: true })
  mkdirSync(evidenceDir, { recursive: true })
  writeFileSync(rawWasmPath, minimalWasiGuest())

  const inventory = readFamilyInventory(REPO_ROOT, family)
  try {
    for (const program of inventory.programs) {
      if (family === "git-wasi") {
        stageThreadedForkFixture(
          rawWasmPath,
          join(publicDir, "git.wasm"),
          nativePrep,
          optimizerExecutable,
        )
        continue
      }
      sdk.tooling.stageProgram(
        rawWasmPath,
        join(publicDir, `${program.id}.wasm`),
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        { optimizerExecutable, prepare: nativePrep, emitReferences: false },
      )
    }
  } finally {
    cli.dispose()
  }

  writeFileSync(join(publicDir, `${family}-NOTICES.txt`), `${wasiLibcNotices()}\n`)
  const meta = FAMILY_LICENSE_METADATA[family]
  const licenseFiles = meta.packageLicenseFiles
    .concat(meta.extraLicenseFiles)
    .map((file) => ({ name: file.publicFilename }))
  for (const lic of licenseFiles) writeFileSync(join(publicDir, lic.name), "fixture license\n")

  const programFiles = inventory.programs.flatMap((program) => [
    `${program.id}.wasm`,
    `${program.id}.wasm.gz`,
    `${program.id}.wasm.br`,
    `${program.id}-program.json`,
  ])
  const publicNames = programFiles
    .concat(
      [`${family}-NOTICES.txt`],
      licenseFiles.map((lic) => lic.name),
    )
    .toSorted()

  const admitted = admitProgramArtifacts(publicDir, {
    family,
    files: publicNames,
    requireCompanions: true,
    requireWasiLibcNotice: true,
  })
  const admittedById = new Map(admitted.programs.map((entry) => [entry.id, entry]))
  const publicFiles: FamilyBundlePublicFile[] = publicNames.map((filename) => {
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

  const spdx = collectFamilySpdxClosure({
    family,
    packageName: family,
    packageVersion: "0.0.0",
    declaredSpdx: meta.declaredSpdx,
    packageLicensePaths: meta.packageLicenseFiles.map((entry) => entry.publicFilename),
    admittedRoot: publicDir,
    artifacts: publicFiles.map((file) => ({
      path: file.filename,
      bytes: file.bytes,
      sha256: file.sha256,
    })),
    upstreams: deriveUpstreamsFromSourceLock(REPO_ROOT, family),
  })
  const spdxJson = `${JSON.stringify(spdx, null, 2)}\n`
  writeFileSync(join(evidenceDir, "spdx.json"), spdxJson)

  const manifest: FamilyBundleManifest = {
    schema: FAMILY_BUNDLE_SCHEMA,
    qualificationMode: QUALIFICATION_MODE.FULL,
    family,
    sourceDirectory: `packages/${family}`,
    sourceCommit: SAMPLE_COMMIT,
    sourceTree: SAMPLE_TREE,
    runId: "9001",
    runAttempt: "2",
    waffleHostInterface: lock.runtime.waffleHostInterface,
    sdkLockSha256: SAMPLE_LOCK_SHA,
    programs: inventory.programs.map((program) => ({
      id: program.id,
      target: program.target,
      path: program.path,
      aliases: program.aliases,
      wasm: `${program.id}.wasm`,
      gzip: `${program.id}.wasm.gz`,
      brotli: `${program.id}.wasm.br`,
      derivation: `${program.id}-program.json`,
      prepared: admittedById.get(program.id)!.prepared,
    })),
    publicFiles,
    spdxSha256: sha256Hex(spdxJson),
    gates: requiredGatesForFamily(family, QUALIFICATION_MODE.FULL).map((name) => ({
      name,
      passed: true,
    })),
    payloads: [],
  }
  writeFileSync(join(evidenceDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  return { bundleDir, manifest }
}

function cloneBundle(sourceDir: string, root: string, name: string): string {
  const copyDir = join(root, name)
  cpSync(sourceDir, copyDir, { recursive: true })
  return copyDir
}

function writeManifest(bundleDir: string, manifest: unknown): void {
  writeFileSync(
    join(bundleDir, "evidence", "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  )
}

function checkBrowserEvidence(bundleDir: string, base: FamilyBundleManifest, cold: boolean): void {
  const family = "git-wasi"
  const mode = cold ? QUALIFICATION_MODE.FULL : QUALIFICATION_MODE.STAGED_CACHE_RESTORE
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim()
  const paths = browserHelpers(family)
    .map((helper) => helper.evidence)
    .concat(
      requiredColdEvidencePathsForFamily(family),
      `sources/git-wasi-source-${"a".repeat(64)}.tar.gz`,
    )
  mkdirSync(join(bundleDir, "sources"), { recursive: true })
  const evidenceFiles = paths.map((path) => {
    const file = join(bundleDir, path)
    if (!existsSync(file)) writeFileSync(file, minimalWasiGuest())
    const bytes = readFileSync(file)
    return { path, bytes: bytes.length, sha256: sha256Hex(bytes) }
  })
  const manifest = {
    ...base,
    qualificationMode: mode,
    sourceCommit,
    inputDigest: computeFamilyInputDigest(REPO_ROOT, family, sourceCommit),
    gates: requiredGatesForFamily(family, mode).map((name) => ({ name, passed: true })),
    evidenceFiles,
  }
  const verify = () => verifyFamilyBundleDirectory(bundleDir, family, { requireColdBuild: cold })
  writeManifest(bundleDir, manifest)
  expect(verify).not.toThrow()
  writeManifest(bundleDir, { ...manifest, evidenceFiles: undefined })
  expect(verify).toThrow(/evidenceFiles/)
  const helper = evidenceFiles[0]!
  writeManifest(bundleDir, { ...manifest, evidenceFiles: evidenceFiles.concat(helper) })
  expect(verify).toThrow(/Duplicate/)
  writeManifest(bundleDir, manifest)
  const path = join(bundleDir, helper.path)
  const bytes = readFileSync(path)
  writeFileSync(path, "changed")
  expect(verify).toThrow(/size mismatch/)
  writeFileSync(path, Buffer.alloc(bytes.length))
  expect(verify).toThrow(/sha256 mismatch/)
  rmSync(path)
  writeManifest(bundleDir, { ...manifest, evidenceFiles: evidenceFiles.slice(1) })
  expect(verify).toThrow(/Missing required browser helper/)
}

describe("verifyFamilyBundleDirectory and safe bundle publishing", () => {
  test("requires all hash-bound Git browser helpers in cold and restored bundles", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-bundle-"))
    try {
      const { bundleDir, manifest } = await createValidBundle(root, "git-wasi")
      checkBrowserEvidence(bundleDir, manifest, true)
      checkBrowserEvidence(bundleDir, manifest, false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  test("verifies valid bundles and rejects payload, metadata, SPDX, gate, and cross-program reference drift", async () => {
    const root = mkdtempSync(join(tmpdir(), "waffle-family-bundle-test-"))
    try {
      const { bundleDir, manifest } = await createValidBundle(root, "grep")
      const verified = verifyFamilyBundleDirectory(bundleDir, "grep", {
        repoRoot: REPO_ROOT,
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
      const mutated = Buffer.from(readFileSync(wasmPath))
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

      // Complete gate list with one failed result
      const failedGate = cloneBundle(bundleDir, root, "failed-gate")
      writeManifest(failedGate, {
        ...manifest,
        gates: manifest.gates.map((gate, idx) =>
          idx === manifest.gates.length - 1 ? { ...gate, passed: false } : gate,
        ),
      })
      expect(() => verifyFamilyBundleDirectory(failedGate, "grep")).toThrow(
        /failing or missing gate/,
      )

      // Incomplete gate list & partial-skip-build mode
      const incompleteGates = cloneBundle(bundleDir, root, "incomplete-gates")
      writeManifest(incompleteGates, {
        ...manifest,
        gates: [{ name: "grep:test:wasi", passed: true }],
      })
      expect(() => verifyFamilyBundleDirectory(incompleteGates, "grep")).toThrow(
        /required gate set/,
      )

      const partialBundle = cloneBundle(bundleDir, root, "partial-bundle")
      writeManifest(partialBundle, {
        ...manifest,
        qualificationMode: QUALIFICATION_MODE.PARTIAL_SKIP_BUILD,
        gates: requiredGatesForFamily("grep", QUALIFICATION_MODE.PARTIAL_SKIP_BUILD).map(
          (name) => ({ name, passed: true }),
        ),
      })
      expect(() => verifyFamilyBundleDirectory(partialBundle, "grep")).toThrow(
        /not a full qualification bundle/,
      )
      expect(
        verifyFamilyBundleDirectory(partialBundle, "grep", { allowPartialSkipBuild: true }).manifest
          .qualificationMode,
      ).toBe(QUALIFICATION_MODE.PARTIAL_SKIP_BUILD)

      // Threaded target on grep (public bytes untouched)
      const wrongTarget = cloneBundle(bundleDir, root, "wrong-target")
      writeManifest(wrongTarget, {
        ...manifest,
        programs: [{ ...manifest.programs[0]!, target: WASI_TARGETS.wasip1Threads }],
      })
      expect(() => verifyFamilyBundleDirectory(wrongTarget, "grep")).toThrow(/not allowed/)

      // Non-canonical logicalPath (dot segment & embedded NUL, public bytes untouched)
      const badLogical = cloneBundle(bundleDir, root, "bad-logical")
      writeManifest(badLogical, {
        ...manifest,
        publicFiles: manifest.publicFiles.map((file, idx) =>
          idx === 0 ? { ...file, logicalPath: `./${file.logicalPath}` } : file,
        ),
      })
      expect(() => verifyFamilyBundleDirectory(badLogical, "grep")).toThrow(
        /Non-canonical logical artifact path/,
      )

      const nulLogical = cloneBundle(bundleDir, root, "nul-logical")
      writeManifest(nulLogical, {
        ...manifest,
        publicFiles: manifest.publicFiles.map((file, idx) =>
          idx === 0 ? { ...file, logicalPath: `${file.logicalPath}\0extra` } : file,
        ),
      })
      expect(() => verifyFamilyBundleDirectory(nulLogical, "grep")).toThrow(
        /Non-canonical logical artifact path/,
      )

      // Manifest-only symbols, install path, and argv0 drift (public bytes untouched)
      const badSymbols = cloneBundle(bundleDir, root, "bad-symbols")
      writeManifest(badSymbols, {
        ...manifest,
        programs: [{ ...manifest.programs[0]!, symbols: "grep-symbols.json" }],
      })
      expect(() => verifyFamilyBundleDirectory(badSymbols, "grep")).toThrow(
        /Symbols record mismatch/,
      )

      const badInstallPath = cloneBundle(bundleDir, root, "bad-install-path")
      writeManifest(badInstallPath, {
        ...manifest,
        programs: [{ ...manifest.programs[0]!, path: "/usr/bin/other-grep" }],
      })
      expect(() => verifyFamilyBundleDirectory(badInstallPath, "grep")).toThrow(
        /path differs from checked-in inventory/,
      )

      const badArgv0 = cloneBundle(bundleDir, root, "bad-argv0")
      writeManifest(badArgv0, {
        ...manifest,
        programs: [{ ...manifest.programs[0]!, argv0: "/bin/other-grep" }],
      })
      expect(() => verifyFamilyBundleDirectory(badArgv0, "grep")).toThrow(
        /argv0 differs from checked-in inventory/,
      )

      // Missing checked-in inventory for an onboarded family must fail (never silently skip)
      const emptyRepo = join(root, "missing-inventory-repo")
      mkdirSync(join(emptyRepo, "packages", "grep"), { recursive: true })
      cpSync(
        join(REPO_ROOT, "packages", "grep", "sources.lock.json"),
        join(emptyRepo, "packages", "grep", "sources.lock.json"),
      )
      expect(() => verifyFamilyBundleDirectory(bundleDir, "grep", { repoRoot: emptyRepo })).toThrow(
        /Missing required checked-in inventory/,
      )

      // Duplicate JSON key in manifest
      const dupKey = cloneBundle(bundleDir, root, "dup-key")
      const rawManifest = readFileSync(join(dupKey, "evidence", "manifest.json"), "utf8")
      writeFileSync(
        join(dupKey, "evidence", "manifest.json"),
        rawManifest.replace('"runId": "9001",', '"runId": "9001", "runId": "9001",'),
      )
      expect(() => verifyFamilyBundleDirectory(dupKey, "grep")).toThrow(/Duplicate JSON key/)

      // Stale SPDX closure digest mismatch
      const staleSpdx = cloneBundle(bundleDir, root, "stale-spdx")
      writeFileSync(
        join(staleSpdx, "evidence", "spdx.json"),
        '{"schema":"waffle-spdx-closure/1"}\n',
      )
      expect(() => verifyFamilyBundleDirectory(staleSpdx, "grep")).toThrow(/SPDX closure sha256/)

      // Changed SPDX artifact hash even with recomputed closure digest
      const driftedSpdxArtifact = cloneBundle(bundleDir, root, "drifted-spdx-artifact")
      const spdxWithArtifacts = JSON.parse(
        readFileSync(join(driftedSpdxArtifact, "evidence", "spdx.json"), "utf8"),
      ) as {
        readonly artifacts: { sha256: string }[]
      }
      spdxWithArtifacts.artifacts[0]!.sha256 = "0".repeat(64)
      const driftedSpdxJson = `${JSON.stringify(spdxWithArtifacts, null, 2)}\n`
      writeFileSync(join(driftedSpdxArtifact, "evidence", "spdx.json"), driftedSpdxJson)
      writeManifest(driftedSpdxArtifact, {
        ...manifest,
        spdxSha256: sha256Hex(driftedSpdxJson),
      })
      expect(() => verifyFamilyBundleDirectory(driftedSpdxArtifact, "grep")).toThrow(
        /SPDX sha256 mismatch/,
      )

      // Removing all upstream components from SPDX even with updated spdxSha256
      const strippedUpstreams = cloneBundle(bundleDir, root, "stripped-upstreams")
      const spdxObj = JSON.parse(
        readFileSync(join(strippedUpstreams, "evidence", "spdx.json"), "utf8"),
      ) as {
        readonly components: { readonly role: string }[]
      }
      const noUpstreamsJson = `${JSON.stringify(
        {
          ...spdxObj,
          components: spdxObj.components.filter(
            (component) => component.role !== SPDX_COMPONENT_ROLE.UPSTREAM,
          ),
        },
        null,
        2,
      )}\n`
      writeFileSync(join(strippedUpstreams, "evidence", "spdx.json"), noUpstreamsJson)
      writeManifest(strippedUpstreams, { ...manifest, spdxSha256: sha256Hex(noUpstreamsJson) })
      expect(() => verifyFamilyBundleDirectory(strippedUpstreams, "grep")).toThrow(
        /SPDX upstream component count/,
      )

      // Symlink inside public/
      const symlinkBundle = cloneBundle(bundleDir, root, "symlink-public")
      const noticePath = join(symlinkBundle, "public", "grep-NOTICES.txt")
      const targetPath = join(symlinkBundle, "real-notices.txt")
      writeFileSync(targetPath, readFileSync(noticePath))
      rmSync(noticePath)
      symlinkSync(targetPath, noticePath)
      expect(() => verifyFamilyBundleDirectory(symlinkBundle, "grep")).toThrow(/symlink/i)

      // Multi-program bundle: diff referencing cmp's gzip/derivation or duplicate alias (public bytes untouched)
      const diffutils = await createValidBundle(root, "diffutils")
      expect(
        verifyFamilyBundleDirectory(diffutils.bundleDir, "diffutils").manifest.programs.map(
          (p) => p.id,
        ),
      ).toEqual(["diff", "cmp"])

      const swappedWasm = cloneBundle(diffutils.bundleDir, root, "swapped-wasm")
      writeManifest(swappedWasm, {
        ...diffutils.manifest,
        programs: diffutils.manifest.programs.map((program) =>
          program.id === "diff" ? { ...program, wasm: "cmp.wasm" } : program,
        ),
      })
      expect(() => verifyFamilyBundleDirectory(swappedWasm, "diffutils")).toThrow(
        /wasm reference mismatch/,
      )

      const swappedBrotli = cloneBundle(diffutils.bundleDir, root, "swapped-brotli")
      writeManifest(swappedBrotli, {
        ...diffutils.manifest,
        programs: diffutils.manifest.programs.map((program) =>
          program.id === "diff" ? { ...program, brotli: "cmp.wasm.br" } : program,
        ),
      })
      expect(() => verifyFamilyBundleDirectory(swappedBrotli, "diffutils")).toThrow(
        /brotli reference mismatch/,
      )

      const swappedGzip = cloneBundle(diffutils.bundleDir, root, "swapped-gzip")
      writeManifest(swappedGzip, {
        ...diffutils.manifest,
        programs: diffutils.manifest.programs.map((program) =>
          program.id === "diff" ? { ...program, gzip: "cmp.wasm.gz" } : program,
        ),
      })
      expect(() => verifyFamilyBundleDirectory(swappedGzip, "diffutils")).toThrow(
        /gzip reference mismatch/,
      )

      const swappedDerivation = cloneBundle(diffutils.bundleDir, root, "swapped-derivation")
      writeManifest(swappedDerivation, {
        ...diffutils.manifest,
        programs: diffutils.manifest.programs.map((program) =>
          program.id === "diff" ? { ...program, derivation: "cmp-program.json" } : program,
        ),
      })
      expect(() => verifyFamilyBundleDirectory(swappedDerivation, "diffutils")).toThrow(
        /derivation reference mismatch/,
      )

      const dupAlias = cloneBundle(diffutils.bundleDir, root, "dup-alias")
      writeManifest(dupAlias, {
        ...diffutils.manifest,
        programs: diffutils.manifest.programs.map((program) =>
          program.id === "diff" ? { ...program, aliases: ["/bin/cmp"] } : program,
        ),
      })
      expect(() => verifyFamilyBundleDirectory(dupAlias, "diffutils")).toThrow(
        /Duplicate install alias/,
      )

      // Safe bundle publishing refuses non-empty target directory and preserves pre-existing sentinel file
      const nonEmptyTarget = join(root, "existing-target")
      mkdirSync(nonEmptyTarget, { recursive: true })
      const sentinelPath = join(nonEmptyTarget, "sentinel.txt")
      writeFileSync(sentinelPath, "preserve-me\n")
      expect(() => assertSafeBundleTargetDirectory(nonEmptyTarget)).toThrow(/non-empty target/)
      expect(() => publishStagedBundleDirectory(bundleDir, nonEmptyTarget)).toThrow(
        /non-empty target/,
      )
      expect(readFileSync(sentinelPath, "utf8")).toBe("preserve-me\n")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
