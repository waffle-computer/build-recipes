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
import { dirname, join, resolve } from "node:path"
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
import {
  stageOrdinaryContinuationFixture,
  stageThreadedForkFixture,
} from "./threads/threaded-fork-fixture.ts"
import { computeFamilyInputDigest } from "./staged-cache/program-key.ts"
import { admitProgramArtifacts } from "./program-admission.ts"
import { collectFamilySpdxClosure, SPDX_COMPONENT_ROLE } from "./program-license-closure.ts"
import { wasiLibcNotices } from "./notices/library-notices.ts"
import { BLENDER_THREAD_MAXIMUM_PAGES } from "./linked-artifacts.ts"
import {
  BLENDER_RESOURCES_FILENAME,
  BLENDER_SITE_PACKAGES_DIR,
  createBlenderResourcesTarGz,
} from "./payloads/blender.ts"
import {
  expectedMediaTypeForFilename,
  FAMILY,
  ORDINARY_CONTINUATION_PROGRAM_IDS,
  releaseWasmFile,
  WASI_TARGETS,
} from "./release-schema.ts"
import {
  readCacheFileSafe,
  readCommittedSdkLock,
  writeCacheFileAtomic,
} from "./runtime-bootstrap.ts"
import {
  createPinnedProgramPreparation,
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
  const nativePrep = await createPinnedProgramPreparation(cli.executablePath, sdk.tooling, {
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
          nativePrep("git", []),
          optimizerExecutable,
        )
        continue
      }
      if (ORDINARY_CONTINUATION_PROGRAM_IDS.has(program.id)) {
        stageOrdinaryContinuationFixture(
          join(root, `${program.id}-raw.wasm`),
          join(publicDir, `${program.id}.wasm`),
          nativePrep(program.id),
          optimizerExecutable,
        )
        continue
      }
      sdk.tooling.stageProgram(
        rawWasmPath,
        join(publicDir, `${program.id}.wasm`),
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        { optimizerExecutable, prepare: nativePrep(program.id), emitReferences: false },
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
      copies: [],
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

function minimalThreadedWasiGuest(maxPages: number): Uint8Array {
  const typeSection = wasmSection(
    1,
    [0x03, 0x60, 0x01, 0x7f, 0x01, 0x7f, 0x60, 0x00, 0x00, 0x60, 0x02, 0x7f, 0x7f, 0x00],
  )
  const importSection = wasmSection(
    2,
    [0x02].concat(
      encodeName("env"),
      encodeName("memory"),
      [0x02, 0x03],
      encodeU32(16384),
      encodeU32(maxPages),
      encodeName("wasi"),
      encodeName("thread-spawn"),
      [0x00, 0x00],
    ),
  )
  const funcSection = wasmSection(3, [0x02, 0x01, 0x02])
  const exportSection = wasmSection(
    7,
    [0x02].concat(
      encodeName("_start"),
      [0x00, 0x01],
      encodeName("wasi_thread_start"),
      [0x00, 0x02],
    ),
  )
  const codeSection = wasmSection(10, [0x02].concat(wasmBody([]), wasmBody([])))
  const targetFeatures = wasmSection(
    0,
    encodeName("target_features").concat(
      [0x02, 0x2b],
      encodeName("atomics"),
      [0x2b],
      encodeName("bulk-memory"),
    ),
  )
  return new Uint8Array(
    [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].concat(
      typeSection,
      importSection,
      funcSection,
      exportSection,
      codeSection,
      targetFeatures,
    ),
  )
}

function createBlenderFixtureRepo(root: string): {
  readonly fixtureRepoRoot: string
  readonly resourcesDir: string
} {
  const fixtureRepoRoot = join(root, "fixture-repo")
  for (const rel of [
    "packages/blender/package-artifacts.json",
    "packages/blender/LICENSE",
    "packages/blender/licenses/COPYING.txt",
    "packages/blender/licenses/release-license-license.md.txt",
    "packages/static-libs/sources.lock.json",
    "packages/wink/sources.lock.json",
    "packages/epoxy-wink/sources.lock.json",
    "packages/webgpu-sdk/sources.lock.json",
    "packages/python/third-party/cpython/provenance.json",
  ]) {
    const dest = join(fixtureRepoRoot, rel)
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(join(REPO_ROOT, rel), dest)
  }
  const resourcesDir = join(root, "blender-resources")
  const writeRes = (rel: string, content: string | Buffer) => {
    const full = join(resourcesDir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  writeRes("datafiles/colormanagement/config.ocio", "ocio_profile_version: 2\n")
  writeRes("datafiles/fonts/Inter.woff2", "woff2-fixture")
  writeRes("scripts/modules/bpy/utils/__init__.py", "# bpy.utils\n")

  const rawLock = JSON.parse(
    readFileSync(join(REPO_ROOT, "packages/blender/sources.lock.json"), "utf8"),
  ) as {
    pythonPackages: Record<string, { licenses: { path: string; sha256: string }[] }>
  }
  for (const [pkgName, entry] of Object.entries(rawLock.pythonPackages)) {
    for (const lic of entry.licenses) {
      const content = Buffer.from(`fixture license for ${pkgName} (${lic.path})\n`)
      writeRes(`${BLENDER_SITE_PACKAGES_DIR}/${lic.path}`, content)
      lic.sha256 = sha256Hex(content)
    }
  }
  const lockDest = join(fixtureRepoRoot, "packages/blender/sources.lock.json")
  mkdirSync(dirname(lockDest), { recursive: true })
  writeFileSync(lockDest, `${JSON.stringify(rawLock, null, 2)}\n`)
  return { fixtureRepoRoot, resourcesDir }
}

async function createValidBlenderBundle(root: string) {
  const { fixtureRepoRoot, resourcesDir } = createBlenderFixtureRepo(root)
  const lock = readCommittedSdkLock(REPO_ROOT)
  const cacheDir = defaultSdkCacheDir(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir })
  const cli = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir })
  const optimizerExecutable = await resolvePinnedOptimizer(sdk, cacheDir, root)
  const nativePrep = await createPinnedProgramPreparation(cli.executablePath, sdk.tooling, {
    expectedBinarySha256: cli.binarySha256,
  })
  const bundleDir = join(root, "bundle-blender")
  const publicDir = join(bundleDir, "public")
  const evidenceDir = join(bundleDir, "evidence")
  mkdirSync(publicDir, { recursive: true })
  mkdirSync(evidenceDir, { recursive: true })
  const rawWasmPath = join(root, "blender-raw.wasm")
  writeFileSync(rawWasmPath, minimalThreadedWasiGuest(BLENDER_THREAD_MAXIMUM_PAGES))
  try {
    sdk.tooling.stageProgram(
      rawWasmPath,
      join(publicDir, "blender.wasm"),
      {
        profile: sdk.tooling.VerificationMode.None,
        target: WASI_TARGETS.wasip1Threads,
        threadMaximumPages: BLENDER_THREAD_MAXIMUM_PAGES,
      },
      undefined,
      { optimizerExecutable, prepare: nativePrep("blender"), emitReferences: false },
    )
  } finally {
    cli.dispose()
  }

  const { archive: resourcesArchive } = createBlenderResourcesTarGz(resourcesDir, {
    repoRoot: fixtureRepoRoot,
  })
  writeFileSync(join(publicDir, BLENDER_RESOURCES_FILENAME), resourcesArchive)
  writeFileSync(join(publicDir, "blender-NOTICES.txt"), `${wasiLibcNotices()}\n`)
  const meta = FAMILY_LICENSE_METADATA[FAMILY.BLENDER]
  const licenseFiles = meta.packageLicenseFiles.concat(meta.extraLicenseFiles)
  for (const lic of licenseFiles) {
    writeFileSync(join(publicDir, lic.publicFilename), "fixture license\n")
  }
  const publicNames = [
    "blender.wasm",
    "blender.wasm.gz",
    "blender.wasm.br",
    "blender-program.json",
    BLENDER_RESOURCES_FILENAME,
    "blender-NOTICES.txt",
  ].concat(licenseFiles.map((lic) => lic.publicFilename))
  publicNames.sort()
  const admitted = admitProgramArtifacts(publicDir, {
    family: FAMILY.BLENDER,
    files: publicNames,
    recipeRoot: join(fixtureRepoRoot, "packages/blender"),
    requireCompanions: true,
    requireWasiLibcNotice: true,
  })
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
    family: FAMILY.BLENDER,
    packageName: FAMILY.BLENDER,
    packageVersion: "0.0.0",
    declaredSpdx: meta.declaredSpdx,
    packageLicensePaths: meta.packageLicenseFiles.map((entry) => entry.publicFilename),
    admittedRoot: publicDir,
    artifacts: publicFiles.map((file) => ({
      path: file.filename,
      bytes: file.bytes,
      sha256: file.sha256,
    })),
    upstreams: deriveUpstreamsFromSourceLock(fixtureRepoRoot, FAMILY.BLENDER),
  })
  const spdxJson = `${JSON.stringify(spdx, null, 2)}\n`
  writeFileSync(join(evidenceDir, "spdx.json"), spdxJson)
  const inventory = readFamilyInventory(fixtureRepoRoot, FAMILY.BLENDER)
  const manifest: FamilyBundleManifest = {
    schema: FAMILY_BUNDLE_SCHEMA,
    qualificationMode: QUALIFICATION_MODE.FULL,
    family: FAMILY.BLENDER,
    sourceDirectory: "packages/blender",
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
      copies: [],
      derivation: `${program.id}-program.json`,
      prepared: admitted.programs[0]!.prepared,
    })),
    publicFiles,
    spdxSha256: sha256Hex(spdxJson),
    gates: requiredGatesForFamily(FAMILY.BLENDER, QUALIFICATION_MODE.FULL).map((name) => ({
      name,
      passed: true,
    })),
    payloads: admitted.payloads.map(({ path: _path, ...payload }) => payload),
  }
  writeManifest(bundleDir, manifest)
  return { fixtureRepoRoot, bundleDir, manifest, spdx }
}

test("blender bundle enforces 50-component SPDX closure and required gates", async () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-blender-bundle-"))
  try {
    const { fixtureRepoRoot, bundleDir, manifest, spdx } = await createValidBlenderBundle(root)
    const verified = verifyFamilyBundleDirectory(bundleDir, FAMILY.BLENDER, {
      repoRoot: fixtureRepoRoot,
    })
    expect(verified.manifest.family).toBe(FAMILY.BLENDER)

    // Removing a linked static library component (manifold) fails closed.
    const missingManifold = cloneBundle(bundleDir, root, "missing-manifold")
    const spdxNoManifold = `${JSON.stringify(
      { ...spdx, components: spdx.components.filter((entry) => entry.name !== "manifold") },
      null,
      2,
    )}\n`
    writeFileSync(join(missingManifold, "evidence/spdx.json"), spdxNoManifold)
    writeManifest(missingManifold, { ...manifest, spdxSha256: sha256Hex(spdxNoManifold) })
    expect(() =>
      verifyFamilyBundleDirectory(missingManifold, FAMILY.BLENDER, { repoRoot: fixtureRepoRoot }),
    ).toThrow(/SPDX upstream component count/)

    // Removing a font component (DejaVu Sans Mono) fails closed.
    const missingFont = cloneBundle(bundleDir, root, "missing-font")
    const spdxNoFont = `${JSON.stringify(
      { ...spdx, components: spdx.components.filter((entry) => entry.name !== "DejaVu Sans Mono") },
      null,
      2,
    )}\n`
    writeFileSync(join(missingFont, "evidence/spdx.json"), spdxNoFont)
    writeManifest(missingFont, { ...manifest, spdxSha256: sha256Hex(spdxNoFont) })
    expect(() =>
      verifyFamilyBundleDirectory(missingFont, FAMILY.BLENDER, { repoRoot: fixtureRepoRoot }),
    ).toThrow(/SPDX upstream component count/)

    // Removing wasi-libc fails closed.
    const missingLibc = cloneBundle(bundleDir, root, "missing-libc")
    const spdxNoLibc = `${JSON.stringify(
      {
        ...spdx,
        components: spdx.components.filter((entry) => entry.role !== SPDX_COMPONENT_ROLE.WASI_LIBC),
      },
      null,
      2,
    )}\n`
    writeFileSync(join(missingLibc, "evidence/spdx.json"), spdxNoLibc)
    writeManifest(missingLibc, { ...manifest, spdxSha256: sha256Hex(spdxNoLibc) })
    expect(() =>
      verifyFamilyBundleDirectory(missingLibc, FAMILY.BLENDER, { repoRoot: fixtureRepoRoot }),
    ).toThrow(/SPDX closure missing wasi-libc/)

    // Removing a required gate (blender:test-data) fails closed.
    const missingGate = cloneBundle(bundleDir, root, "missing-gate")
    writeManifest(missingGate, {
      ...manifest,
      gates: manifest.gates.filter((gate) => gate.name !== "blender:test-data"),
    })
    expect(() =>
      verifyFamilyBundleDirectory(missingGate, FAMILY.BLENDER, { repoRoot: fixtureRepoRoot }),
    ).toThrow(/gates do not match required gate set/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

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

      // Manifest-only symbols and install path drift (public bytes untouched)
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
      ).toEqual(["diff", "cmp", "diff3", "sdiff"])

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

      const inventedCopies = cloneBundle(diffutils.bundleDir, root, "invented-copies")
      writeManifest(inventedCopies, {
        ...diffutils.manifest,
        programs: diffutils.manifest.programs.map((program) =>
          program.id === "diff"
            ? { ...program, copies: [releaseWasmFile("diff.fork.wasm")] }
            : program,
        ),
      })
      expect(() => verifyFamilyBundleDirectory(inventedCopies, "diffutils")).toThrow(
        /copies differ from its derivation/,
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
