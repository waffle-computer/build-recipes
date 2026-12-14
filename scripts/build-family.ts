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
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  FAMILY_BUNDLE_SCHEMA,
  verifyFamilyBundleDirectory,
  type FamilyBundleGateResult,
  type FamilyBundleManifest,
  type FamilyBundleProgramRecord,
  type FamilyBundlePublicFile,
} from "../tools/family-bundle.ts"
import {
  deriveUpstreamsFromSourceLock,
  FAMILY_LICENSE_METADATA,
  QUALIFICATION_MODE,
  readFamilyInventory,
  SLICE_2B3_FAMILIES,
  type OnboardedFamily,
} from "../tools/family-spec.ts"
import { verifyLinkedInventoryArtifacts } from "../tools/linked-artifacts.ts"
import { admitProgramArtifacts } from "../tools/program-admission.ts"
import {
  collectFamilySpdxClosure,
  type AdmittedLogicalArtifact,
} from "../tools/program-license-closure.ts"
import { expectedMediaTypeForFilename, type CanonicalFamily } from "../tools/release-schema.ts"
import { assertNoSymlinkPath, readCommittedSdkLock } from "../tools/runtime-bootstrap.ts"
import {
  defaultSdkCacheDir,
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
} from "../tools/wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

export { SLICE_2B3_FAMILIES, type OnboardedFamily }

interface GateCommand {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
}

interface RawRouteCheck {
  readonly routeId: string
  readonly wasmPath: string
}

interface FamilyProducerSpec {
  readonly family: OnboardedFamily
  readonly prepareSteps: readonly GateCommand[]
  readonly buildSteps: readonly GateCommand[]
  readonly verifySteps: readonly GateCommand[]
  readonly rawRoutes: readonly RawRouteCheck[]
  readonly extraEvidenceFiles: readonly string[]
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function pkgDir(family: OnboardedFamily): string {
  return resolve(REPO_ROOT, "packages", family)
}

function buildFamilySpecs(): Readonly<Record<OnboardedFamily, FamilyProducerSpec>> {
  return {
    awk: {
      family: "awk",
      prepareSteps: [],
      buildSteps: [
        { name: "awk:build", command: "bun", args: ["run", "prepare:package"], cwd: pkgDir("awk") },
        { name: "awk:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("awk") },
      ],
      verifySteps: [
        {
          name: "awk:test:source",
          command: "bun",
          args: ["run", "test:source"],
          cwd: pkgDir("awk"),
        },
        {
          name: "awk:test:oracle",
          command: "bun",
          args: ["run", "test:oracle"],
          cwd: pkgDir("awk"),
        },
        { name: "awk:test:wasm", command: "bun", args: ["run", "test:wasm"], cwd: pkgDir("awk") },
        { name: "awk:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("awk") },
        {
          name: "awk:test:artifacts",
          command: "bun",
          args: ["run", "test:artifacts"],
          cwd: pkgDir("awk"),
        },
        { name: "awk:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("awk") },
      ],
      rawRoutes: [
        {
          routeId: "awk-onetrueawk-c",
          wasmPath: resolve(REPO_ROOT, ".build/awk/wasm32-wasip1/release/awk.wasm"),
        },
      ],
      extraEvidenceFiles: ["dist/awk.sizes.json"],
    },
    diffutils: {
      family: "diffutils",
      prepareSteps: [],
      buildSteps: [
        {
          name: "diffutils:native-oracle",
          command: "bun",
          args: ["run", "native-oracle"],
          cwd: pkgDir("diffutils"),
        },
        {
          name: "diffutils:build",
          command: "bun",
          args: ["run", "prepare:package"],
          cwd: pkgDir("diffutils"),
        },
        {
          name: "diffutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("diffutils"),
        },
      ],
      verifySteps: [
        {
          name: "diffutils:test:source",
          command: "bun",
          args: ["run", "test:source"],
          cwd: pkgDir("diffutils"),
        },
        { name: "diffutils:test", command: "bun", args: ["run", "test"], cwd: pkgDir("diffutils") },
        {
          name: "diffutils:test:wasi",
          command: "bun",
          args: ["run", "test:wasi"],
          cwd: pkgDir("diffutils"),
        },
        {
          name: "diffutils:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("diffutils"),
        },
      ],
      rawRoutes: [
        {
          routeId: "diffutils-gnu-c",
          wasmPath: resolve(pkgDir("diffutils"), ".build/build/src/diff"),
        },
        {
          routeId: "diffutils-gnu-c",
          wasmPath: resolve(pkgDir("diffutils"), ".build/build/src/cmp"),
        },
      ],
      extraEvidenceFiles: ["dist/diffutils.sizes.json"],
    },
    "git-wasi": {
      family: "git-wasi",
      prepareSteps: [
        {
          name: "git-wasi:prepare",
          command: "node",
          args: ["scripts/build-git-wasi.ts", "--prepare"],
          cwd: pkgDir("git-wasi"),
        },
      ],
      buildSteps: [
        {
          name: "git-wasi:prepare",
          command: "node",
          args: ["scripts/build-git-wasi.ts", "--prepare"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:native",
          command: "node",
          args: ["scripts/build-git-wasi.ts", "--native"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:build",
          command: "node",
          args: ["scripts/build-git-wasi.ts"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir("git-wasi"),
        },
      ],
      verifySteps: [
        {
          name: "git-wasi:test:source",
          command: "node",
          args: ["--test", "tests/source.test.ts"],
          cwd: pkgDir("git-wasi"),
          env: { GIT_WASI_CHECK_ARTIFACTS: "1" },
        },
        {
          name: "git-wasi:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:test:wasi",
          command: "bun",
          args: [
            "test",
            "--parallel=2",
            "tests/git-foreground-wasi.test.ts",
            "tests/git-local-wasi.test.ts",
          ],
          cwd: pkgDir("git-wasi"),
          env: { GIT_WASI_CHECK_ARTIFACTS: "1" },
        },
      ],
      rawRoutes: [
        {
          routeId: "git-wasi-upstream-c",
          wasmPath: resolve(REPO_ROOT, ".build/git-wasi/wasm32-wasip1/release/git.wasm"),
        },
      ],
      extraEvidenceFiles: ["dist/git.sizes.json", "dist/git.source.json"],
    },
    grep: {
      family: "grep",
      prepareSteps: [],
      buildSteps: [
        {
          name: "grep:build:native",
          command: "bun",
          args: ["run", "build:native"],
          cwd: pkgDir("grep"),
        },
        {
          name: "grep:build",
          command: "bun",
          args: ["run", "prepare:package"],
          cwd: pkgDir("grep"),
        },
      ],
      verifySteps: [
        {
          name: "grep:test:build-route",
          command: "bun",
          args: ["run", "test:build-route"],
          cwd: pkgDir("grep"),
        },
        {
          name: "grep:test:native",
          command: "bun",
          args: ["run", "test:native"],
          cwd: pkgDir("grep"),
        },
        { name: "grep:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("grep") },
        { name: "grep:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("grep") },
      ],
      rawRoutes: [
        {
          routeId: "grep-freebsd-c",
          wasmPath: resolve(REPO_ROOT, ".build/grep/wasm32-wasip1/release/grep.wasm"),
        },
      ],
      extraEvidenceFiles: ["dist/grep.sizes.json"],
    },
    jq: {
      family: "jq",
      prepareSteps: [
        {
          name: "jq:prepare",
          command: "node",
          args: ["scripts/build-jq.ts", "--prepare"],
          cwd: pkgDir("jq"),
        },
      ],
      buildSteps: [
        {
          name: "jq:prepare",
          command: "node",
          args: ["scripts/build-jq.ts", "--prepare"],
          cwd: pkgDir("jq"),
        },
        {
          name: "jq:build:native",
          command: "bun",
          args: ["run", "build:native"],
          cwd: pkgDir("jq"),
        },
        { name: "jq:build", command: "bun", args: ["run", "prepare:package"], cwd: pkgDir("jq") },
        { name: "jq:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("jq") },
      ],
      verifySteps: [
        { name: "jq:test:source", command: "bun", args: ["run", "test:source"], cwd: pkgDir("jq") },
        { name: "jq:test:oracle", command: "bun", args: ["run", "test:oracle"], cwd: pkgDir("jq") },
        { name: "jq:test", command: "bun", args: ["run", "test"], cwd: pkgDir("jq") },
        {
          name: "jq:test:upstream",
          command: "bun",
          args: ["run", "test:upstream"],
          cwd: pkgDir("jq"),
        },
        { name: "jq:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("jq") },
        { name: "jq:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("jq") },
      ],
      rawRoutes: [
        {
          routeId: "jq-upstream-c",
          wasmPath: resolve(pkgDir("jq"), ".build/jq-build/jq"),
        },
      ],
      extraEvidenceFiles: ["dist/jq.sizes.json"],
    },
    tar: {
      family: "tar",
      prepareSteps: [
        {
          name: "tar:prepare",
          command: "node",
          args: ["scripts/build-tar.ts", "--prepare"],
          cwd: pkgDir("tar"),
        },
      ],
      buildSteps: [
        {
          name: "tar:prepare",
          command: "node",
          args: ["scripts/build-tar.ts", "--prepare"],
          cwd: pkgDir("tar"),
        },
        {
          name: "tar:native",
          command: "node",
          args: ["scripts/build-tar.ts", "--native"],
          cwd: pkgDir("tar"),
        },
        { name: "tar:build", command: "node", args: ["scripts/build-tar.ts"], cwd: pkgDir("tar") },
        { name: "tar:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("tar") },
      ],
      verifySteps: [
        {
          name: "tar:test:native",
          command: "node",
          args: ["scripts/test-native.ts"],
          cwd: pkgDir("tar"),
        },
        {
          name: "tar:test:source",
          command: "node",
          args: ["--test", "tests/source.test.ts"],
          cwd: pkgDir("tar"),
          env: { TAR_CHECK_ARTIFACTS: "1" },
        },
        { name: "tar:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("tar") },
        { name: "tar:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("tar") },
      ],
      rawRoutes: [
        {
          routeId: "tar-libarchive-c",
          wasmPath: resolve(REPO_ROOT, ".build/tar/wasm32-wasip1/release/tar.wasm"),
        },
      ],
      extraEvidenceFiles: ["dist/tar.sizes.json", "dist/tar.source.json"],
    },
  }
}

function runGate(step: GateCommand, gates: FamilyBundleGateResult[]): void {
  execFileSync(step.command, Array.from(step.args), {
    cwd: step.cwd,
    env: { ...process.env, ...step.env },
    stdio: "inherit",
    maxBuffer: 32 * 1024 * 1024,
  })
  gates.push({ name: step.name, passed: true })
}

function gitRevParse(spec: string): string {
  return execFileSync("git", ["rev-parse", spec], { cwd: REPO_ROOT, encoding: "utf8" }).trim()
}

export function parseCliArgs(argv: readonly string[]): {
  readonly family: OnboardedFamily
  readonly bundleDir?: string
  readonly skipBuild: boolean
  readonly prepareOnly: boolean
} {
  const familyArg = argv[0]
  assert.ok(
    familyArg && (SLICE_2B3_FAMILIES as readonly string[]).includes(familyArg),
    `Usage: bun scripts/build-family.ts <${SLICE_2B3_FAMILIES.join("|")}> [--bundle-dir <dir>] [--skip-build] [--prepare-only]`,
  )
  let bundleDir: string | undefined
  let skipBuild = false
  let prepareOnly = false
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--bundle-dir") {
      bundleDir = argv[++i]
      assert.ok(bundleDir, "Missing value for --bundle-dir")
    } else if (arg === "--skip-build") {
      skipBuild = true
    } else if (arg === "--prepare-only") {
      prepareOnly = true
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  assert.ok(!(skipBuild && prepareOnly), "--skip-build and --prepare-only cannot be combined")
  return {
    family: familyArg as OnboardedFamily,
    bundleDir: bundleDir ? resolve(bundleDir) : undefined,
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
  rmSync(stagingDir, { recursive: true, force: true })
}

function copyPublicAndBuildSpdx(
  family: OnboardedFamily,
  packageRoot: string,
  admitted: ReturnType<typeof admitProgramArtifacts>,
  publicDir: string,
): {
  readonly publicFiles: FamilyBundlePublicFile[]
  readonly spdx: ReturnType<typeof collectFamilySpdxClosure>
} {
  const licenseMeta = FAMILY_LICENSE_METADATA[family]
  const upstreams = deriveUpstreamsFromSourceLock(REPO_ROOT, family)
  const publicFiles: FamilyBundlePublicFile[] = []
  const spdxArtifacts: AdmittedLogicalArtifact[] = []
  const recordPublic = (srcPath: string, logicalPath: string, filename: string) => {
    const destPath = join(publicDir, filename)
    copyFileSync(srcPath, destPath)
    const bytes = readFileSync(destPath)
    const digest = sha256Hex(bytes)
    const mediaType = expectedMediaTypeForFilename(filename)
    assert.ok(mediaType, `Disallowed public release filename: ${filename}`)
    publicFiles.push({ logicalPath, filename, bytes: bytes.byteLength, sha256: digest, mediaType })
    spdxArtifacts.push({ path: filename, bytes: bytes.byteLength, sha256: digest })
  }

  for (const relPath of admitted.files) {
    const base = basename(relPath)
    if (base.endsWith(".sizes.json") || base.endsWith(".source.json")) continue
    const publicName = base === "THIRD_PARTY_NOTICES.txt" ? `${family}-NOTICES.txt` : base
    recordPublic(resolve(packageRoot, relPath), relPath, publicName)
  }

  for (const lic of licenseMeta.packageLicenseFiles.concat(licenseMeta.extraLicenseFiles)) {
    recordPublic(resolve(packageRoot, lic.sourceRelative), lic.sourceRelative, lic.publicFilename)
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
  })
  return { publicFiles, spdx }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  const spec = buildFamilySpecs()[args.family]
  const packageRoot = pkgDir(args.family)

  if (args.prepareOnly) {
    const prepareGates: FamilyBundleGateResult[] = []
    for (const step of spec.prepareSteps) runGate(step, prepareGates)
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

  const targetBundleDir = args.bundleDir ?? resolve(REPO_ROOT, ".build", "bundles", args.family)
  assertSafeBundleTargetDirectory(targetBundleDir)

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
  if (!args.skipBuild) {
    for (const step of spec.buildSteps) runGate(step, gates)
  }
  for (const step of spec.verifySteps) runGate(step, gates)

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

    const { publicFiles, spdx } = copyPublicAndBuildSpdx(
      args.family,
      packageRoot,
      admitted,
      publicDir,
    )
    gates.push({ name: `${args.family}:spdx-closure`, passed: true })

    for (const evidenceRel of spec.extraEvidenceFiles) {
      const src = resolve(packageRoot, evidenceRel)
      if (existsSync(src)) copyFileSync(src, join(evidenceDir, basename(evidenceRel)))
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
        ...(program.argv0 ? { argv0: program.argv0 } : {}),
        wasm: `${program.id}.wasm`,
        gzip: `${program.id}.wasm.gz`,
        brotli: `${program.id}.wasm.br`,
        derivation: `${program.id}-program.json`,
        prepared: admittedEntry.prepared,
        ...(admittedEntry.symbolsPath ? { symbols: basename(admittedEntry.symbolsPath) } : {}),
      }
    })

    const qualificationMode = args.skipBuild
      ? QUALIFICATION_MODE.PARTIAL_SKIP_BUILD
      : QUALIFICATION_MODE.FULL
    const manifest: FamilyBundleManifest = {
      schema: FAMILY_BUNDLE_SCHEMA,
      qualificationMode,
      family: args.family as CanonicalFamily,
      sourceDirectory: `packages/${args.family}`,
      sourceCommit: gitRevParse("HEAD"),
      sourceTree: gitRevParse(`HEAD:packages/${args.family}`),
      runId: process.env.GITHUB_RUN_ID ?? "local",
      runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? "1",
      waffleHostInterface: lock.runtime.waffleHostInterface,
      sdkLockSha256,
      programs,
      publicFiles: publicFiles.toSorted((left, right) =>
        left.filename.localeCompare(right.filename),
      ),
      spdxSha256,
      gates,
    }
    writeFileSync(join(evidenceDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)

    const verified = verifyFamilyBundleDirectory(stagingDir, args.family, {
      repoRoot: REPO_ROOT,
      expectedSdkLockSha256: sdkLockSha256,
      expectedWaffleHostInterface: lock.runtime.waffleHostInterface,
      allowPartialSkipBuild: args.skipBuild,
    })
    publishStagedBundleDirectory(stagingDir, targetBundleDir)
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
