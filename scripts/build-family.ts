import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import {
  FAMILY_BUNDLE_SCHEMA,
  verifyFamilyBundleDirectory,
  type FamilyBundleGateResult,
  type FamilyBundleManifest,
  type FamilyBundleProgramRecord,
  type FamilyBundlePublicFile,
} from "../tools/family-bundle.ts"
import { verifyLinkedInventoryArtifacts } from "../tools/linked-artifacts.ts"
import { admitProgramArtifacts } from "../tools/program-admission.ts"
import {
  collectFamilySpdxClosure,
  type AdmittedLogicalArtifact,
  type UpstreamLicenseDeclaration,
} from "../tools/program-license-closure.ts"
import {
  expectedMediaTypeForFilename,
  type CanonicalFamily,
  type WasiTargetName,
} from "../tools/release-schema.ts"
import { readCommittedSdkLock } from "../tools/runtime-bootstrap.ts"
import {
  defaultSdkCacheDir,
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
} from "../tools/wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

export const SLICE_2B3_FAMILIES = ["awk", "diffutils", "git-wasi", "grep", "jq", "tar"] as const
export type OnboardedFamily = (typeof SLICE_2B3_FAMILIES)[number]

interface GateCommand {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
}

interface LicenseFileCopy {
  readonly sourceRelative: string
  readonly publicFilename: string
}

interface RawRouteCheck {
  readonly routeId: string
  readonly wasmPath: string
}

interface FamilyProducerSpec {
  readonly family: OnboardedFamily
  readonly declaredSpdx: string
  readonly packageLicenseFiles: readonly LicenseFileCopy[]
  readonly extraLicenseFiles: readonly LicenseFileCopy[]
  readonly upstreams: readonly UpstreamLicenseDeclaration[]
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
      declaredSpdx: "MIT",
      packageLicenseFiles: [
        { sourceRelative: "LICENSE", publicFilename: "awk-license-LICENSE.txt" },
      ],
      extraLicenseFiles: [],
      upstreams: [
        {
          name: "onetrueawk",
          version: "20250116",
          declaredSpdx: "Lucent Technologies permissive license",
          licenseTextPaths: ["awk-license-LICENSE.txt"],
        },
      ],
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
      declaredSpdx: "MIT AND GPL-3.0-or-later",
      packageLicenseFiles: [
        { sourceRelative: "LICENSE", publicFilename: "diffutils-license-LICENSE.txt" },
        { sourceRelative: "LICENSE.gnu", publicFilename: "diffutils-license-LICENSE.gnu.txt" },
      ],
      extraLicenseFiles: [],
      upstreams: [
        {
          name: "diffutils",
          version: "3.12",
          declaredSpdx: "GPL-3.0-or-later",
          licenseTextPaths: ["diffutils-license-LICENSE.gnu.txt"],
        },
      ],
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
      declaredSpdx: "GPL-2.0-only",
      packageLicenseFiles: [
        { sourceRelative: "LICENSE", publicFilename: "git-wasi-license-LICENSE.txt" },
        {
          sourceRelative: "licenses/LICENSE.git",
          publicFilename: "git-wasi-license-LICENSE.git.txt",
        },
      ],
      extraLicenseFiles: [
        {
          sourceRelative: "licenses/LICENSE.zlib",
          publicFilename: "git-wasi-license-LICENSE.zlib.txt",
        },
      ],
      upstreams: [
        {
          name: "git",
          version: "2.56.0",
          declaredSpdx: "GPL-2.0-only",
          licenseTextPaths: ["git-wasi-license-LICENSE.git.txt"],
        },
        {
          name: "zlib",
          version: "1.4",
          declaredSpdx: "Zlib",
          licenseTextPaths: ["git-wasi-license-LICENSE.zlib.txt"],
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
      declaredSpdx: "MIT AND BSD-2-Clause",
      packageLicenseFiles: [
        { sourceRelative: "LICENSE", publicFilename: "grep-license-LICENSE.txt" },
        {
          sourceRelative: "licenses/LICENSE.freebsd-grep",
          publicFilename: "grep-license-LICENSE.freebsd-grep.txt",
        },
      ],
      extraLicenseFiles: [],
      upstreams: [
        {
          name: "freebsd-grep",
          version: "14.2",
          declaredSpdx: "BSD-2-Clause",
          licenseTextPaths: ["grep-license-LICENSE.freebsd-grep.txt"],
        },
      ],
      buildSteps: [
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
      declaredSpdx: "MIT",
      packageLicenseFiles: [
        { sourceRelative: "LICENSE", publicFilename: "jq-license-LICENSE.txt" },
        { sourceRelative: "LICENSE.jq", publicFilename: "jq-license-LICENSE.jq.txt" },
      ],
      extraLicenseFiles: [
        {
          sourceRelative: "licenses/oniguruma-COPYING.txt",
          publicFilename: "jq-license-oniguruma-COPYING.txt",
        },
      ],
      upstreams: [
        {
          name: "jq",
          version: "1.8.2",
          declaredSpdx: "MIT",
          licenseTextPaths: ["jq-license-LICENSE.jq.txt"],
        },
        {
          name: "oniguruma",
          version: "6.9.10",
          declaredSpdx: "BSD-2-Clause",
          licenseTextPaths: ["jq-license-oniguruma-COPYING.txt"],
        },
      ],
      buildSteps: [
        {
          name: "jq:prepare",
          command: "node",
          args: ["scripts/build-jq.ts", "--prepare"],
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
      declaredSpdx: "MIT",
      packageLicenseFiles: [
        { sourceRelative: "LICENSE", publicFilename: "tar-license-LICENSE.txt" },
      ],
      extraLicenseFiles: [
        {
          sourceRelative: "licenses/LICENSE.libarchive",
          publicFilename: "tar-license-LICENSE.libarchive.txt",
        },
        {
          sourceRelative: "licenses/LICENSE.zlib",
          publicFilename: "tar-license-LICENSE.zlib.txt",
        },
      ],
      upstreams: [
        {
          name: "libarchive",
          version: "3.8.11",
          declaredSpdx: "BSD-2-Clause AND CC0-1.0",
          licenseTextPaths: ["tar-license-LICENSE.libarchive.txt"],
        },
        {
          name: "zlib",
          version: "1.4",
          declaredSpdx: "Zlib",
          licenseTextPaths: ["tar-license-LICENSE.zlib.txt"],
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

function parseCliArgs(argv: readonly string[]): {
  readonly family: OnboardedFamily
  readonly bundleDir?: string
  readonly skipBuild: boolean
} {
  const familyArg = argv[0]
  assert.ok(
    familyArg && (SLICE_2B3_FAMILIES as readonly string[]).includes(familyArg),
    `Usage: bun scripts/build-family.ts <${SLICE_2B3_FAMILIES.join("|")}> [--bundle-dir <dir>] [--skip-build]`,
  )
  let bundleDir: string | undefined
  let skipBuild = false
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--bundle-dir") bundleDir = argv[++i]
    else if (arg === "--skip-build") skipBuild = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return {
    family: familyArg as OnboardedFamily,
    bundleDir: bundleDir ? resolve(bundleDir) : undefined,
    skipBuild,
  }
}

interface PackageInventoryManifest {
  readonly files: readonly string[]
  readonly programs: readonly {
    readonly id: string
    readonly target: WasiTargetName
    readonly path: string
    readonly aliases: readonly string[]
    readonly argv0?: string
  }[]
}

function copyPublicAndBuildSpdx(
  spec: FamilyProducerSpec,
  packageRoot: string,
  admitted: ReturnType<typeof admitProgramArtifacts>,
  publicDir: string,
): {
  readonly publicFiles: FamilyBundlePublicFile[]
  readonly spdx: ReturnType<typeof collectFamilySpdxClosure>
} {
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
    const publicName = base === "THIRD_PARTY_NOTICES.txt" ? `${spec.family}-NOTICES.txt` : base
    recordPublic(resolve(packageRoot, relPath), relPath, publicName)
  }

  for (const lic of spec.packageLicenseFiles.concat(spec.extraLicenseFiles)) {
    recordPublic(resolve(packageRoot, lic.sourceRelative), lic.sourceRelative, lic.publicFilename)
  }

  const spdx = collectFamilySpdxClosure({
    family: spec.family,
    packageName: spec.family,
    packageVersion: "0.0.0",
    declaredSpdx: spec.declaredSpdx,
    packageLicensePaths: spec.packageLicenseFiles.map((entry) => entry.publicFilename),
    admittedRoot: publicDir,
    artifacts: spdxArtifacts,
    upstreams: spec.upstreams,
  })
  return { publicFiles, spdx }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  const spec = buildFamilySpecs()[args.family]
  const packageRoot = pkgDir(args.family)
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

  const bundleDir = args.bundleDir ?? resolve(REPO_ROOT, ".build", "bundles", args.family)
  rmSync(bundleDir, { recursive: true, force: true })
  const publicDir = join(bundleDir, "public")
  const evidenceDir = join(bundleDir, "evidence")
  mkdirSync(publicDir, { recursive: true })
  mkdirSync(evidenceDir, { recursive: true })

  const { publicFiles, spdx } = copyPublicAndBuildSpdx(spec, packageRoot, admitted, publicDir)
  gates.push({ name: `${args.family}:spdx-closure`, passed: true })

  for (const evidenceRel of spec.extraEvidenceFiles) {
    const src = resolve(packageRoot, evidenceRel)
    if (existsSync(src)) copyFileSync(src, join(evidenceDir, basename(evidenceRel)))
  }

  const spdxJson = `${JSON.stringify(spdx, null, 2)}\n`
  writeFileSync(join(evidenceDir, "spdx.json"), spdxJson)
  const spdxSha256 = sha256Hex(spdxJson)

  const pkgInventory = JSON.parse(
    readFileSync(join(packageRoot, "package-artifacts.json"), "utf8"),
  ) as PackageInventoryManifest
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

  const manifest: FamilyBundleManifest = {
    schema: FAMILY_BUNDLE_SCHEMA,
    family: args.family as CanonicalFamily,
    sourceDirectory: `packages/${args.family}`,
    sourceCommit: gitRevParse("HEAD"),
    sourceTree: gitRevParse(`HEAD:packages/${args.family}`),
    runId: process.env.GITHUB_RUN_ID ?? "local",
    runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? "1",
    waffleHostInterface: lock.runtime.waffleHostInterface,
    sdkLockSha256,
    programs,
    publicFiles: publicFiles.toSorted((left, right) => left.filename.localeCompare(right.filename)),
    spdxSha256,
    gates,
  }
  writeFileSync(join(evidenceDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)

  const verified = verifyFamilyBundleDirectory(bundleDir, args.family, sdkLockSha256)
  console.log(
    JSON.stringify(
      {
        family: verified.manifest.family,
        bundleDir: verified.bundleDir,
        manifestSha256: verified.manifestSha256,
        publicFileCount: verified.manifest.publicFiles.length,
        gateCount: verified.manifest.gates.length,
      },
      null,
      2,
    ),
  )
}

await main()
