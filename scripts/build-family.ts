import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { WASI_THREADS_TARGET, wasiTarget } from "@waffle-os/runtime/tooling"
import { writeEchoPairEvidence } from "../packages/coreutils/scripts/echo-artifact.ts"
import { prepareChecksumSource } from "../packages/coreutils/scripts/prepare-checksum-source.ts"
import { prepareUtilitiesSource } from "../packages/coreutils/scripts/prepare-utilities-source.ts"
import {
  populateCoreutilsSnapshot,
  restoreCoreutilsSnapshot,
} from "../packages/coreutils/scripts/staged-cache.ts"
import { writeXargsArtifact } from "../packages/findutils/scripts/xargs-artifact.ts"
import { metadataFile as xanMetadataFile } from "../packages/xan/scripts/source.ts"
import {
  collectBundleSubtreeFiles,
  FAMILY_BUNDLE_SCHEMA,
  verifyFamilyBundleDirectory,
  type FamilyBundleEvidenceFile,
  type FamilyBundleGateResult,
  type FamilyBundleManifest,
  type FamilyBundleProgramRecord,
  type FamilyBundlePublicFile,
} from "../tools/family-bundle.ts"
import {
  assertCompiledSourcesListed,
  compiledSourcesGate,
  familyUpstream,
  isCompiledFamily,
} from "../tools/notices/compiled-sources.ts"
import {
  publicBytes,
  publicFilename,
  type ReleasedSource,
} from "../tools/notices/public-notices.ts"
import { withCargoHome } from "../tools/offline/build-paths.ts"
import {
  assertFamilySourcesCommitted,
  verifyFamilyOfflineProof,
} from "../tools/offline/family-offline-proof.ts"
import {
  browserHelpers,
  deriveUpstreamsFromSourceLock,
  FAMILY_EXTRA_EVIDENCE_FILES,
  FAMILY_LICENSE_METADATA,
  licenseFileSourcePath,
  ONBOARDED_FAMILIES_LIST,
  QUALIFICATION_MODE,
  readFamilyInventory,
  type OnboardedFamily,
} from "../tools/family-spec.ts"
import { computeFamilyInputDigest } from "../tools/staged-cache/program-key.ts"
import { verifyLinkedInventoryArtifacts } from "../tools/linked-artifacts.ts"
import { admitProgramArtifacts } from "../tools/program-admission.ts"
import {
  collectFamilySpdxClosure,
  SPDX_COMPONENT_ROLE,
  type AdmittedLogicalArtifact,
  type CargoGraphInput,
} from "../tools/program-license-closure.ts"
import {
  populateProgramSnapshot,
  restoreProgramSnapshot,
} from "../tools/staged-cache/program-cache.ts"
import { isStagedProgramFamily } from "../tools/staged-cache/snapshot.ts"
import {
  expectedMediaTypeForFilename,
  FAMILY,
  RELEASE_FAMILIES,
  releaseWasmFile,
  type KnownFamily,
} from "../tools/release-schema.ts"
import { assertNoSymlinkPath, readCommittedSdkLock } from "../tools/runtime-bootstrap.ts"
import {
  defaultSdkCacheDir,
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
} from "../tools/wafflify-cli.ts"

import {
  pkgDir,
  producerSpecForFamily,
  rawRoutesForFamily,
  REPO_ROOT,
  type FamilyProducerSpec,
} from "./build-family-specs.ts"
import { runGate, stripTokens } from "./run-gate/run-gate.ts"
import { runTracedBuild } from "./traced-build.ts"

export { ONBOARDED_FAMILIES_LIST, rawRoutesForFamily, type OnboardedFamily }

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}
function gitRevParse(spec: string): string {
  return execFileSync("git", ["rev-parse", spec], { cwd: REPO_ROOT, encoding: "utf8" }).trim()
}

export function parseCliArgs(argv: readonly string[]): {
  readonly family: KnownFamily
  readonly bundleDir?: string
  readonly stagedCacheDir?: string
  readonly skipBuild: boolean
  readonly prepareOnly: boolean
} {
  const familyArg = argv[0]
  assert.ok(
    familyArg && (RELEASE_FAMILIES as readonly string[]).includes(familyArg),
    `Usage: bun scripts/build-family.ts <${RELEASE_FAMILIES.join("|")}> [--bundle-dir <dir>] [--staged-cache-dir <dir>] [--skip-build] [--prepare-only]`,
  )
  let bundleDir: string | undefined
  let stagedCacheDir: string | undefined
  let skipBuild = false
  let prepareOnly = false
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--bundle-dir") {
      bundleDir = argv[++i]
      assert.ok(bundleDir, "Missing value for --bundle-dir")
    } else if (arg === "--staged-cache-dir") {
      stagedCacheDir = argv[++i]
      assert.ok(stagedCacheDir, "Missing value for --staged-cache-dir")
    } else if (arg === "--skip-build") {
      skipBuild = true
    } else if (arg === "--prepare-only") {
      prepareOnly = true
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  assert.ok(!(skipBuild && prepareOnly), "--skip-build and --prepare-only cannot be combined")
  assert.ok(
    !(stagedCacheDir && prepareOnly),
    "--staged-cache-dir and --prepare-only cannot be combined",
  )
  assert.ok(
    !(stagedCacheDir && skipBuild),
    "--staged-cache-dir and --skip-build cannot be combined",
  )
  const family = familyArg as KnownFamily
  if (stagedCacheDir !== undefined) {
    assert.ok(
      family === FAMILY.COREUTILS || isStagedProgramFamily(family),
      `Family ${family} does not support --staged-cache-dir`,
    )
  }
  return {
    family,
    bundleDir: bundleDir ? resolve(bundleDir) : undefined,
    stagedCacheDir: stagedCacheDir ? resolve(stagedCacheDir) : undefined,
    skipBuild,
    prepareOnly,
  }
}

export function assertSafeBundleTargetDirectory(targetDir: string): void {
  const resolved = resolve(targetDir)
  assert.ok(resolved !== "/", "Refusing to write bundle into filesystem root")
  const parent = dirname(resolved)
  assertNoSymlinkPath(parent)
  if (!existsSync(resolved)) return
  const stat = lstatSync(resolved)
  assert.ok(!stat.isSymbolicLink(), `Refusing to write bundle through symlink: ${resolved}`)
  assert.ok(stat.isDirectory(), `Bundle target exists and is not a directory: ${resolved}`)
  const existing = readdirSync(resolved)
  assert.equal(
    existing.length,
    0,
    `Refusing to overwrite non-empty target directory (${existing.length} entries): ${resolved}`,
  )
}

export function publishStagedBundleDirectory(stagingDir: string, targetDir: string): void {
  const resolvedTarget = resolve(targetDir)
  assertSafeBundleTargetDirectory(resolvedTarget)
  mkdirSync(dirname(resolvedTarget), { recursive: true })
  if (!existsSync(resolvedTarget)) {
    renameSync(stagingDir, resolvedTarget)
    return
  }
  renameSync(join(stagingDir, "public"), join(resolvedTarget, "public"))
  renameSync(join(stagingDir, "evidence"), join(resolvedTarget, "evidence"))
  const stagedSources = join(stagingDir, "sources")
  if (existsSync(stagedSources)) {
    renameSync(stagedSources, join(resolvedTarget, "sources"))
  }
  rmSync(stagingDir, { recursive: true, force: true })
}

export function cargoGraphsForFamily(family: KnownFamily): readonly CargoGraphInput[] {
  if (family === FAMILY.HOSTCTL) {
    return [
      { manifestRoot: pkgDir(FAMILY.HOSTCTL), roots: ["waffle-hostctl"], targets: [wasiTarget] },
    ]
  }
  if (family === FAMILY.INIT) {
    return [{ manifestRoot: pkgDir(FAMILY.INIT), roots: ["waffle-init"], targets: [wasiTarget] }]
  }
  if (family === FAMILY.SED) {
    return [{ manifestRoot: pkgDir("sed"), roots: ["shell-sed"], targets: [wasiTarget] }]
  }
  if (family === FAMILY.FINDUTILS) {
    return [{ manifestRoot: REPO_ROOT, roots: ["waffle-findutils-source"], targets: [wasiTarget] }]
  }
  if (family === FAMILY.RIPGREP) {
    const ripgrepRoot = resolve(pkgDir("ripgrep"), ".sources/ripgrep")
    return [
      {
        manifestRoot: ripgrepRoot,
        roots: ["ripgrep"],
        targets: [wasiTarget],
        noDefaultFeatures: true,
      },
      {
        manifestRoot: ripgrepRoot,
        roots: ["ripgrep"],
        targets: [WASI_THREADS_TARGET],
        noDefaultFeatures: true,
        features: "wasi-threads",
      },
    ]
  }
  if (family === FAMILY.XAN) {
    const metadata: unknown = JSON.parse(readFileSync(xanMetadataFile, "utf8"))
    return [
      {
        manifestRoot: pkgDir(FAMILY.XAN),
        roots: [FAMILY.XAN],
        targets: [WASI_THREADS_TARGET],
        metadataByTarget: new Map([[WASI_THREADS_TARGET, metadata]]),
      },
    ]
  }
  if (family === FAMILY.COREUTILS) {
    const coreutilsDir = pkgDir("coreutils")
    return [
      {
        manifestRoot: REPO_ROOT,
        roots: [
          "waffle-coreutils",
          "waffle-cut",
          "waffle-tr",
          "waffle-wc",
          "waffle-echo",
          "waffle-date",
          "waffle-sleep",
          "waffle-coreutils-unmodified",
        ],
        targets: [wasiTarget],
      },
      {
        manifestRoot: coreutilsDir,
        manifestPath: resolve(coreutilsDir, "crates/checksums/Cargo.toml"),
        roots: ["waffle-coreutils-checksums"],
        targets: [wasiTarget],
      },
      {
        manifestRoot: coreutilsDir,
        manifestPath: resolve(coreutilsDir, "crates/utilities/Cargo.toml"),
        roots: ["waffle-coreutils-utilities"],
        targets: [wasiTarget, WASI_THREADS_TARGET],
      },
    ]
  }
  return []
}

function copyPublicAndBuildSpdx(
  family: KnownFamily,
  packageRoot: string,
  admitted: ReturnType<typeof admitProgramArtifacts>,
  publicDir: string,
  source: ReleasedSource,
): {
  readonly publicFiles: FamilyBundlePublicFile[]
  readonly spdx: ReturnType<typeof collectFamilySpdxClosure>
} {
  const licenseMeta = FAMILY_LICENSE_METADATA[family]
  const upstreams = deriveUpstreamsFromSourceLock(REPO_ROOT, family)
  const cargoGraphs = cargoGraphsForFamily(family)
  const publicFiles: FamilyBundlePublicFile[] = []
  const spdxArtifacts: AdmittedLogicalArtifact[] = []
  const recordPublic = (bytes: Uint8Array, logicalPath: string, filename: string) => {
    writeFileSync(join(publicDir, filename), bytes)
    const digest = sha256Hex(bytes)
    const mediaType = expectedMediaTypeForFilename(filename)
    assert.ok(mediaType, `Disallowed public release filename: ${filename}`)
    publicFiles.push({ logicalPath, filename, bytes: bytes.byteLength, sha256: digest, mediaType })
    spdxArtifacts.push({ path: filename, bytes: bytes.byteLength, sha256: digest })
  }

  for (const relPath of admitted.files) {
    const base = basename(relPath)
    if (base.endsWith(".sizes.json") || base.endsWith(".source.json")) continue
    const bytes = readFileSync(resolve(packageRoot, relPath))
    recordPublic(
      publicBytes(family, relPath, bytes, source),
      relPath,
      publicFilename(family, relPath),
    )
  }

  for (const lic of licenseMeta.packageLicenseFiles.concat(licenseMeta.extraLicenseFiles)) {
    recordPublic(
      readFileSync(licenseFileSourcePath(REPO_ROOT, family, lic)),
      lic.sourceRelative,
      lic.publicFilename,
    )
  }

  const spdx = collectFamilySpdxClosure({
    family,
    packageName: family,
    packageVersion: "0.0.0",
    declaredSpdx: licenseMeta.declaredSpdx,
    packageLicensePaths: licenseMeta.packageLicenseFiles.map((entry) => entry.publicFilename),
    admittedRoot: publicDir,
    artifacts: spdxArtifacts,
    upstreams,
    cargoGraphs,
    embeddedLicenseMarkers: admitted.embeddedLicenseMarkers,
  })
  if (cargoGraphs.length > 0) {
    assert.ok(
      spdx.components.some((component) => component.role === SPDX_COMPONENT_ROLE.CARGO_DEPENDENCY),
      `${family}: SPDX closure must contain verified Cargo dependency components`,
    )
  }
  return { publicFiles, spdx }
}

function hasNonEmptyDirectory(directory: string): boolean {
  if (!existsSync(directory)) return false
  const stat = lstatSync(directory)
  if (!stat.isDirectory()) return false
  return readdirSync(directory).length > 0
}

function ensureCargoOfflineMetadataReady(family: KnownFamily): void {
  const cleanEnv = withCargoHome(stripTokens(process.env))
  if (family === FAMILY.SED) {
    const sedRoot = pkgDir("sed")
    execFileSync(
      "cargo",
      ["fetch", "--locked", "--manifest-path", resolve(sedRoot, "Cargo.toml")],
      {
        cwd: sedRoot,
        env: cleanEnv,
        stdio: "inherit",
      },
    )
    return
  }
  if (family === FAMILY.COREUTILS || family === FAMILY.FINDUTILS) {
    execFileSync(
      "cargo",
      ["fetch", "--locked", "--manifest-path", resolve(REPO_ROOT, "Cargo.toml")],
      {
        cwd: REPO_ROOT,
        env: cleanEnv,
        stdio: "inherit",
      },
    )
  }
  if (family === FAMILY.COREUTILS) {
    prepareChecksumSource()
    prepareUtilitiesSource()
    const coreutilsRoot = pkgDir("coreutils")
    for (const rel of ["crates/checksums/Cargo.toml", "crates/utilities/Cargo.toml"]) {
      execFileSync("cargo", ["fetch", "--locked", "--manifest-path", resolve(coreutilsRoot, rel)], {
        cwd: coreutilsRoot,
        env: cleanEnv,
        stdio: "inherit",
      })
    }
  }
}

function restoreFamilyFromStagedCache(family: KnownFamily, cacheDir: string): void {
  if (family === FAMILY.COREUTILS) {
    restoreCoreutilsSnapshot(cacheDir)
    return
  }
  assert.ok(isStagedProgramFamily(family), `Family ${family} has no staged cache snapshot`)
  restoreProgramSnapshot(family, cacheDir)
}

function populateFamilyStagedCache(family: KnownFamily, cacheDir: string): void {
  if (family === FAMILY.COREUTILS) {
    populateCoreutilsSnapshot(cacheDir)
    return
  }
  assert.ok(isStagedProgramFamily(family), `Family ${family} has no staged cache snapshot`)
  populateProgramSnapshot(family, cacheDir)
}

function collectEvidenceInventory(stagingDir: string): FamilyBundleEvidenceFile[] {
  const paths = collectBundleSubtreeFiles(stagingDir, "evidence")
    .filter((rel) => rel !== "evidence/manifest.json")
    .concat(collectBundleSubtreeFiles(stagingDir, "sources"))
    .toSorted()
  return paths.map((rel) => {
    const bytes = readFileSync(join(stagingDir, rel))
    return { path: rel, bytes: bytes.byteLength, sha256: sha256Hex(bytes) }
  })
}

function resolveReleaseMetadata(): {
  readonly sourceCommit: string
  readonly releaseTag?: string
} {
  const sourceCommit = gitRevParse("HEAD")
  const proofCommit = process.env.WAFFLE_PROOF_COMMIT?.trim()
  if (proofCommit) {
    assert.equal(
      sourceCommit,
      proofCommit,
      `Checked-out HEAD ${sourceCommit} !== WAFFLE_PROOF_COMMIT ${proofCommit}`,
    )
  }
  const rawTag = process.env.WAFFLE_RELEASE_TAG?.trim()
  const releaseTag = rawTag && rawTag.length > 0 ? rawTag : undefined
  return { sourceCommit, releaseTag }
}

function emitPairEvidenceIfApplicable(family: KnownFamily, evidenceDir: string): void {
  const pairDir = join(evidenceDir, "pair-evidence")
  if (family === FAMILY.FINDUTILS) {
    writeXargsArtifact(pairDir, { root: REPO_ROOT })
    return
  }
  if (family === FAMILY.COREUTILS) {
    writeEchoPairEvidence(pairDir, { root: REPO_ROOT })
  }
}

async function verifyFamily(spec: FamilyProducerSpec, gates: FamilyBundleGateResult[]) {
  const evidence = new Map<string, Buffer>()
  const fixtures =
    spec.family === FAMILY.GIT_WASI
      ? (await import("../packages/git-wasi/tests/fixtures.ts")).buildTestFixtures()
      : undefined
  try {
    for (const step of spec.verifySteps) {
      const env = {
        ...step.env,
        ...(fixtures ? { GIT_WASI_FIXTURES: fixtures.root } : {}),
        // The build has kept its programs with names there. A test that builds one again must not.
        WAFFLE_NAMED_PROGRAMS_DIR: undefined,
      }
      await runGate({ ...step, env }, gates)
    }
    if (!fixtures) return evidence
    for (const helper of browserHelpers(spec.family)) {
      evidence.set(helper.evidence, readFileSync(fixtures.wasmUrls[helper.id]))
    }
    return evidence
  } finally {
    fixtures?.cleanup()
  }
}

/**
 * Run a family's build. Builds of a C upstream are traced, so a file the compiler reads but the
 * notice list lacks fails the build.
 */
async function buildFromSource(
  spec: FamilyProducerSpec,
  gates: FamilyBundleGateResult[],
): Promise<void> {
  if (!isCompiledFamily(spec.family)) {
    for (const step of spec.buildSteps) await runGate(step, gates)
    return
  }
  const traceDirectory = mkdtempSync(join(tmpdir(), `waffle-trace-${spec.family}-`))
  try {
    const traced = await runTracedBuild(spec, gates, traceDirectory)
    assertCompiledSourcesListed(familyUpstream(spec.family), traced)
  } finally {
    rmSync(traceDirectory, { recursive: true, force: true })
  }
  gates.push({ name: compiledSourcesGate(spec.family), passed: true })
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  const spec = producerSpecForFamily(args.family)
  const packageRoot = pkgDir(args.family)

  if (args.prepareOnly) {
    const prepareGates: FamilyBundleGateResult[] = []
    for (const step of spec.prepareSteps) await runGate(step, prepareGates)
    console.log(
      JSON.stringify({
        family: args.family,
        preparedSteps: prepareGates.map((gate) => gate.name),
      }),
    )
    return
  }

  if (args.skipBuild && process.env.GITHUB_ACTIONS === "true") {
    throw new Error("--skip-build is forbidden under GITHUB_ACTIONS=true")
  }

  assert.ok(
    !process.env.WAFFLE_DEV_SYSROOT,
    "Unset WAFFLE_DEV_SYSROOT: a family bundle is built from the pinned C library",
  )

  const targetBundleDir = args.bundleDir ?? resolve(REPO_ROOT, ".build", "bundles", args.family)
  assertSafeBundleTargetDirectory(targetBundleDir)

  const { sourceCommit, releaseTag } = resolveReleaseMetadata()
  // The offline proof refuses such a checkout too, but only after the whole build.
  if (!args.skipBuild) assertFamilySourcesCommitted(REPO_ROOT, args.family, sourceCommit)

  const lockBytes = readFileSync(join(REPO_ROOT, "waffle-sdk.lock.json"))
  const sdkLockSha256 = sha256Hex(lockBytes)
  const lock = readCommittedSdkLock(REPO_ROOT)

  const pkgJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
    readonly waffleHostInterface?: number
  }
  assert.equal(
    pkgJson.waffleHostInterface,
    lock.runtime.waffleHostInterface,
    `${args.family} waffleHostInterface (${String(pkgJson.waffleHostInterface)}) !== locked ${lock.runtime.waffleHostInterface}`,
  )

  const cacheDir = defaultSdkCacheDir(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir })
  const resolvedCli = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir })
  resolvedCli.dispose()

  const gates: FamilyBundleGateResult[] = [{ name: "sdk-lock-and-cli", passed: true }]
  const restoredFromStagedCache =
    args.stagedCacheDir !== undefined && hasNonEmptyDirectory(args.stagedCacheDir)
  if (restoredFromStagedCache && args.stagedCacheDir) {
    assert.ok(
      spec.postRestoreBuildSteps !== undefined,
      `Family ${args.family} has no staged-cache restore steps`,
    )
    ensureCargoOfflineMetadataReady(args.family)
    restoreFamilyFromStagedCache(args.family, args.stagedCacheDir)
    gates.push({ name: `${args.family}:staged-cache:restore`, passed: true })
    for (const step of spec.postRestoreBuildSteps) await runGate(step, gates)
  } else if (!args.skipBuild) {
    ensureCargoOfflineMetadataReady(args.family)
    await buildFromSource(spec, gates)
  }
  const helperEvidence = await verifyFamily(spec, gates)

  verifyLinkedInventoryArtifacts(
    spec.rawRoutes.map((route) => ({ routeId: route.routeId, wasmPath: route.wasmPath })),
  )
  gates.push({ name: `${args.family}:linked-imports`, passed: true })

  const admitted = admitProgramArtifacts(packageRoot, {
    family: args.family,
    requireCompanions: true,
    requireWasiLibcNotice: true,
  })
  gates.push({ name: `${args.family}:admission`, passed: true })

  const parentDir = dirname(targetBundleDir)
  mkdirSync(parentDir, { recursive: true })
  const stagingDir = mkdtempSync(join(parentDir, `.family-bundle-stage-${args.family}-`))
  try {
    const publicDir = join(stagingDir, "public")
    const evidenceDir = join(stagingDir, "evidence")
    mkdirSync(publicDir, { recursive: true })
    mkdirSync(evidenceDir, { recursive: true })
    for (const [path, bytes] of helperEvidence) writeFileSync(join(stagingDir, path), bytes)

    const { publicFiles, spdx } = copyPublicAndBuildSpdx(
      args.family,
      packageRoot,
      admitted,
      publicDir,
      { repoRoot: REPO_ROOT, sourceCommit, releaseTag },
    )
    gates.push({ name: `${args.family}:spdx-closure`, passed: true })

    for (const evidenceRel of FAMILY_EXTRA_EVIDENCE_FILES[args.family]) {
      const admittedEvidence = admitted.fileDigests.get(evidenceRel)
      assert.ok(
        admittedEvidence,
        `Extra evidence file "${evidenceRel}" missing from admitted files`,
      )
      const src = resolve(packageRoot, evidenceRel)
      const dest = join(evidenceDir, basename(evidenceRel))
      copyFileSync(src, dest)
      const copiedBytes = readFileSync(dest)
      assert.equal(
        copiedBytes.byteLength,
        admittedEvidence.bytes,
        `Evidence copy length mismatch for ${evidenceRel}`,
      )
      assert.equal(
        sha256Hex(copiedBytes),
        admittedEvidence.sha256,
        `Evidence copy SHA-256 mismatch for ${evidenceRel}`,
      )
    }

    if (!args.skipBuild) {
      const offlineProof = await verifyFamilyOfflineProof({
        repoRoot: REPO_ROOT,
        family: args.family,
        packageRoot,
        sourceCommit,
        releaseTag,
        lock,
        sdk,
        spdx,
        publicArtifacts: publicFiles.map((file) => ({
          path: file.filename,
          filename: file.filename,
          bytes: file.bytes,
          sha256: file.sha256,
          mediaType: file.mediaType,
        })),
        admitted,
        rawRoutes: spec.rawRoutes,
        ...(spec.rebuildRaw ? { rebuildRaw: spec.rebuildRaw } : {}),
        crateArchives: spec.crateArchives,
        evidenceDir,
        sdkCacheDir: cacheDir,
        upstreamArchiveDir: process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR,
      })
      const sourcesDir = join(stagingDir, "sources")
      mkdirSync(sourcesDir, { recursive: true })
      writeFileSync(join(sourcesDir, offlineProof.archiveFilename), offlineProof.archiveData)
      writeFileSync(
        join(evidenceDir, "source-receipt.json"),
        `${JSON.stringify(offlineProof.receipt, null, 2)}\n`,
      )
      gates.push({ name: `${args.family}:offline-source-and-parity`, passed: true })
    }

    if (!args.skipBuild || restoredFromStagedCache) {
      emitPairEvidenceIfApplicable(args.family, evidenceDir)
    }

    const spdxJson = `${JSON.stringify(spdx, null, 2)}\n`
    writeFileSync(join(evidenceDir, "spdx.json"), spdxJson)
    const spdxSha256 = sha256Hex(spdxJson)

    const pkgInventory = readFamilyInventory(REPO_ROOT, args.family)
    const admittedById = new Map(admitted.programs.map((entry) => [entry.id, entry]))
    const programs: FamilyBundleProgramRecord[] = pkgInventory.programs.map((program) => {
      const admittedEntry = admittedById.get(program.id)
      assert.ok(admittedEntry, `Missing admitted program entry for ${program.id}`)
      return {
        id: program.id,
        target: program.target,
        path: program.path,
        aliases: program.aliases,
        ...releaseWasmFile(`${program.id}.wasm`),
        copies: admittedEntry.copies.map((file) => releaseWasmFile(basename(file.wasmPath))),
        derivation: `${program.id}-program.json`,
        prepared: admittedEntry.prepared,
        ...(admittedEntry.symbolsPath ? { symbols: basename(admittedEntry.symbolsPath) } : {}),
      }
    })

    let qualificationMode: (typeof QUALIFICATION_MODE)[keyof typeof QUALIFICATION_MODE] =
      QUALIFICATION_MODE.FULL
    if (args.skipBuild) {
      qualificationMode = QUALIFICATION_MODE.PARTIAL_SKIP_BUILD
    } else if (restoredFromStagedCache) {
      qualificationMode = QUALIFICATION_MODE.STAGED_CACHE_RESTORE
    }
    const inputDigest = computeFamilyInputDigest(REPO_ROOT, args.family, sourceCommit)
    const evidenceFiles = collectEvidenceInventory(stagingDir)
    const manifest: FamilyBundleManifest = {
      schema: FAMILY_BUNDLE_SCHEMA,
      qualificationMode,
      family: args.family,
      sourceDirectory: `packages/${args.family}`,
      sourceCommit,
      sourceTree: gitRevParse(`${sourceCommit}:packages/${args.family}`),
      inputDigest,
      ...(releaseTag ? { releaseTag } : {}),
      runId: process.env.GITHUB_RUN_ID ?? "local",
      runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? "1",
      waffleHostInterface: lock.runtime.waffleHostInterface,
      sdkLockSha256,
      programs,
      publicFiles: publicFiles.toSorted((left, right) =>
        left.filename.localeCompare(right.filename),
      ),
      evidenceFiles,
      spdxSha256,
      gates,
      payloads: admitted.payloads.map(({ path: _path, ...payload }) => payload),
    }
    writeFileSync(join(evidenceDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)

    const verified = verifyFamilyBundleDirectory(stagingDir, args.family, {
      repoRoot: REPO_ROOT,
      expectedSdkLockSha256: sdkLockSha256,
      expectedWaffleHostInterface: lock.runtime.waffleHostInterface,
      ...(releaseTag ? { expectedReleaseTag: releaseTag } : {}),
      allowPartialSkipBuild: args.skipBuild,
    })
    publishStagedBundleDirectory(stagingDir, targetBundleDir)
    if (args.stagedCacheDir && !restoredFromStagedCache) {
      populateFamilyStagedCache(args.family, args.stagedCacheDir)
    }
    console.log(
      JSON.stringify(
        {
          family: verified.manifest.family,
          qualificationMode: verified.manifest.qualificationMode,
          bundleDir: targetBundleDir,
          manifestSha256: verified.manifestSha256,
          publicFileCount: verified.manifest.publicFiles.length,
          gateCount: verified.manifest.gates.length,
        },
        null,
        2,
      ),
    )
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  await main()
}
