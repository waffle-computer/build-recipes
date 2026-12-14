import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs"
import { basename, dirname, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  WASI_THREADS_TARGET,
  programBytesIdentity,
  verifyWasiGuest,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import { verifyProgramImports } from "./linked-artifacts.ts"
import { admitProgramArtifacts } from "./program-admission.ts"
import { assertNoSymlinkPath } from "./runtime-bootstrap.ts"
import {
  assertExactRegularFiles,
  assertRealDirectory,
  assertRegularFile,
  copyTreeFile,
  isDisjointPath,
  isStagedProgramFamily,
  sha256,
  stagedProgramFamilies,
  type StagedProgramFamily,
} from "./staged-cache-snapshot.ts"

export const STAGED_CACHE_COMMANDS = {
  VERIFY: "verify",
  RESTORE: "restore",
  POPULATE: "populate",
} as const

export interface RawProgramSpec {
  readonly name: string
  readonly rawFile: string
  readonly target?: WasiTarget
}

export interface NativeOutputSpec {
  readonly directory: string
  readonly executable: string
  readonly receipt?: string
}

export interface FamilySnapshotSpec {
  readonly family: StagedProgramFamily
  readonly packageDir: string
  readonly rawDir: string
  readonly rawPrograms: readonly RawProgramSpec[]
  readonly usesLocales: boolean
  readonly excludedDistFiles: readonly string[]
  readonly recreatePublic: boolean
  readonly forkProfile?: "required"
  readonly native?: NativeOutputSpec
}

export interface ProgramSnapshotOptions {
  readonly root?: string
  readonly pkgRoot?: string
  readonly rawDir?: string
  readonly nativeDir?: string
  readonly verifier?: typeof verifyWasiGuest
  readonly localeVerifier?: (
    rawPath: string,
    programName: string,
    family: StagedProgramFamily,
  ) => void
  readonly copyFile?: (source: string, destination: string) => void
}

const workspaceRoot = resolve(import.meta.dirname, "..")

export const familySnapshotSpecs: Readonly<Record<StagedProgramFamily, FamilySnapshotSpec>> = {
  awk: {
    family: "awk",
    packageDir: "packages/awk",
    rawDir: ".build/awk/wasm32-wasip1/release",
    rawPrograms: [{ name: "awk", rawFile: "awk.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
    native: {
      directory: "packages/awk/.build/native",
      executable: "awk",
      receipt: "awk.json",
    },
  },
  diffutils: {
    family: "diffutils",
    packageDir: "packages/diffutils",
    rawDir: "packages/diffutils/.build/build/src",
    rawPrograms: [
      { name: "diff", rawFile: "diff" },
      { name: "cmp", rawFile: "cmp" },
    ],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  findutils: {
    family: "findutils",
    packageDir: "packages/findutils",
    rawDir: ".build/findutils/wasm32-wasip1/release",
    rawPrograms: [
      { name: "find", rawFile: "find.wasm" },
      { name: "xargs", rawFile: "xargs.wasm" },
    ],
    usesLocales: true,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: true,
  },
  "git-wasi": {
    family: "git-wasi",
    packageDir: "packages/git-wasi",
    rawDir: ".build/git-wasi/wasm32-wasip1/release",
    rawPrograms: [{ name: "git", rawFile: "git.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt", "dist/git.source.json"],
    recreatePublic: false,
    forkProfile: "required",
    native: {
      directory: "packages/git-wasi/.build/native",
      executable: "git",
      receipt: "git.json",
    },
  },
  grep: {
    family: "grep",
    packageDir: "packages/grep",
    rawDir: ".build/grep/wasm32-wasip1/release",
    rawPrograms: [{ name: "grep", rawFile: "grep.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  jq: {
    family: "jq",
    packageDir: "packages/jq",
    rawDir: "packages/jq/.build/jq-build",
    rawPrograms: [{ name: "jq", rawFile: "jq" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  python: {
    family: "python",
    packageDir: "packages/python",
    rawDir: ".build/python/wasm32-wasip1/release",
    rawPrograms: [{ name: "python", rawFile: "python.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  ripgrep: {
    family: "ripgrep",
    packageDir: "packages/ripgrep",
    rawDir: ".build/ripgrep/wasm32-wasip1/release",
    rawPrograms: [
      { name: "rg", rawFile: "rg.wasm" },
      { name: "rg-threads", rawFile: "rg-threads.wasm", target: WASI_THREADS_TARGET },
    ],
    usesLocales: false,
    excludedDistFiles: ["dist/rg.NOTICES.txt"],
    recreatePublic: true,
  },
  sed: {
    family: "sed",
    packageDir: "packages/sed",
    rawDir: ".build/sed/wasm32-wasip1/release",
    rawPrograms: [{ name: "sed", rawFile: "sed.wasm" }],
    usesLocales: true,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: true,
  },
  tar: {
    family: "tar",
    packageDir: "packages/tar",
    rawDir: ".build/tar/wasm32-wasip1/release",
    rawPrograms: [{ name: "tar", rawFile: "tar.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt", "dist/tar.source.json"],
    recreatePublic: false,
    native: {
      directory: "packages/tar/.build/native",
      executable: "tar",
      receipt: "tar.json",
    },
  },
}

function resolvedPaths(spec: FamilySnapshotSpec, options: ProgramSnapshotOptions) {
  const root = resolve(options.root ?? workspaceRoot)
  const pkgRoot = resolve(options.pkgRoot ?? resolve(root, spec.packageDir))
  const rawDir = resolve(options.rawDir ?? resolve(root, spec.rawDir))
  const nativeDir = spec.native
    ? resolve(options.nativeDir ?? resolve(root, spec.native.directory))
    : undefined
  return {
    pkgRoot,
    rawDir,
    distDir: resolve(pkgRoot, "dist"),
    publicDir: resolve(pkgRoot, "public/programs"),
    nativeDir,
  }
}

function assertSnapshotDisjoint(
  snapshotDir: string,
  spec: FamilySnapshotSpec,
  options: ProgramSnapshotOptions,
): void {
  const { pkgRoot, rawDir, distDir, publicDir, nativeDir } = resolvedPaths(spec, options)
  const paths = [pkgRoot, rawDir, distDir, publicDir].concat(nativeDir ? [nativeDir] : [])
  for (const workspacePath of paths) {
    assert.ok(
      isDisjointPath(snapshotDir, workspacePath),
      `${spec.family} staged snapshot ${snapshotDir} must be disjoint from ${workspacePath}`,
    )
  }
}

export function familyStagedRecipeFiles(family: StagedProgramFamily, pkgRoot: string): string[] {
  const spec = familySnapshotSpecs[family]
  const recipe = JSON.parse(readFileSync(resolve(pkgRoot, "package-artifacts.json"), "utf8")) as {
    files: unknown
  }
  assert.ok(
    Array.isArray(recipe.files) && recipe.files.every((entry) => typeof entry === "string"),
    `${family} package-artifacts.json files must be a string list`,
  )
  const excluded = new Set(spec.excludedDistFiles)
  return recipe.files.filter((entry) => !excluded.has(entry))
}

function expectedDistFileNames(spec: FamilySnapshotSpec, recipeFiles: readonly string[]): string[] {
  const excluded = new Set(spec.excludedDistFiles)
  const names = new Set<string>()
  for (const entry of recipeFiles) {
    assert.ok(
      entry.startsWith("dist/"),
      `Unexpected non-dist ${spec.family} recipe entry: ${entry}`,
    )
    assert.ok(
      !excluded.has(entry),
      `${spec.family} snapshot must not cache regenerated file: ${entry}`,
    )
    const rel = entry.slice("dist/".length)
    assert.ok(rel.length > 0 && !rel.includes("/"), `Unexpected nested dist entry: ${entry}`)
    names.add(rel)
    if (rel.endsWith(".wasm")) {
      names.add(`${rel}.gz`)
      names.add(`${rel}.br`)
    }
  }
  return Array.from(names).toSorted()
}

function expectedRawFileNames(spec: FamilySnapshotSpec): string[] {
  return spec.rawPrograms
    .flatMap((program) =>
      spec.usesLocales ? [program.rawFile, `${program.rawFile}.locales.json`] : [program.rawFile],
    )
    .toSorted()
}

function expectedNativeFileNames(spec: FamilySnapshotSpec): string[] {
  if (!spec.native) return []
  return spec.native.receipt
    ? [spec.native.executable, spec.native.receipt].toSorted()
    : [spec.native.executable]
}

function verifyRawProgram(
  snapshotDir: string,
  spec: FamilySnapshotSpec,
  program: RawProgramSpec,
  options: ProgramSnapshotOptions,
): void {
  const verifier = options.verifier ?? verifyWasiGuest
  const rawPath = resolve(snapshotDir, "raw", program.rawFile)
  const rawBytes = assertRegularFile(rawPath, `Raw ${spec.family} guest ${program.name}`)
  verifier(rawPath, {
    profile: "shared",
    ...(program.target ? { target: program.target } : {}),
    ...(spec.forkProfile ? { forkProfile: spec.forkProfile } : {}),
  })
  if (!options.verifier) {
    verifyProgramImports(spec.family, program.name, rawPath, program.target)
  }
  if (spec.usesLocales) {
    assertRegularFile(`${rawPath}.locales.json`, `${spec.family} locale proof ${program.name}`)
    assert.ok(
      options.localeVerifier,
      `${spec.family} snapshot verification requires an injected localeVerifier`,
    )
    options.localeVerifier(rawPath, program.name, spec.family)
  }
  const receiptPath = resolve(snapshotDir, "dist", `${program.name}-program.json`)
  const receipt: unknown = JSON.parse(
    assertRegularFile(receiptPath, `${spec.family} receipt ${program.name}`).toString("utf8"),
  )
  assert.ok(
    receipt && typeof receipt === "object" && "input" in receipt,
    `${spec.family} receipt missing input identity: ${program.name}`,
  )
  assert.deepEqual(
    receipt.input,
    programBytesIdentity(rawBytes),
    `${spec.family} raw guest does not match staged receipt input: ${program.name}`,
  )
}

function verifyNativeOutputs(snapshotDir: string, spec: FamilySnapshotSpec): void {
  if (!spec.native) return
  const nativeRoot = resolve(snapshotDir, "native")
  assertExactRegularFiles(
    nativeRoot,
    expectedNativeFileNames(spec),
    `${spec.family} staged native/`,
  )
  const exeBytes = assertRegularFile(
    resolve(nativeRoot, spec.native.executable),
    `${spec.family} native executable ${spec.native.executable}`,
  )
  if (!spec.native.receipt) return
  const receipt: unknown = JSON.parse(
    assertRegularFile(
      resolve(nativeRoot, spec.native.receipt),
      `${spec.family} native receipt ${spec.native.receipt}`,
    ).toString("utf8"),
  )
  assert.ok(
    receipt && typeof receipt === "object" && "executableSha256" in receipt,
    `${spec.family} native receipt missing executableSha256`,
  )
  assert.equal(
    receipt.executableSha256,
    sha256(exeBytes),
    `${spec.family} native executable hash does not match receipt`,
  )
}

export function verifyProgramSnapshot(
  family: StagedProgramFamily,
  snapshotDirectory: string,
  options: ProgramSnapshotOptions = {},
): readonly string[] {
  const spec = familySnapshotSpecs[family]
  const snapshotDir = resolve(snapshotDirectory)
  assertSnapshotDisjoint(snapshotDir, spec, options)
  assertRealDirectory(snapshotDir, `${family} staged snapshot`)

  const expectedRoots = spec.native ? ["dist", "native", "raw"] : ["dist", "raw"]
  assert.deepEqual(
    readdirSync(snapshotDir).toSorted(),
    expectedRoots,
    `${family} staged snapshot root entries mismatch`,
  )

  const { pkgRoot } = resolvedPaths(spec, options)
  const recipeFiles = familyStagedRecipeFiles(family, pkgRoot)
  const expectedDistNames = expectedDistFileNames(spec, recipeFiles)
  assertExactRegularFiles(
    resolve(snapshotDir, "raw"),
    expectedRawFileNames(spec),
    `${family} staged raw/`,
  )
  assertExactRegularFiles(resolve(snapshotDir, "dist"), expectedDistNames, `${family} staged dist/`)

  const admitted = admitProgramArtifacts(snapshotDir, {
    family,
    requireCompanions: true,
    files: recipeFiles,
  }).files
  const expectedDistPaths = expectedDistNames.map((entry) => `dist/${entry}`).toSorted()
  assert.deepEqual(
    admitted.toSorted(),
    expectedDistPaths,
    `${family} admitted dist/ inventory differs from expected recipe closure`,
  )
  for (const program of spec.rawPrograms) verifyRawProgram(snapshotDir, spec, program, options)
  verifyNativeOutputs(snapshotDir, spec)
  return admitted
}

type DirectoryPromotion = {
  readonly staged: string
  readonly target: string
  readonly backup: string
  hadExisting: boolean
  swapped: boolean
}

function uniqueSiblingPath(targetDir: string, tag: string): string {
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  return resolve(dirname(targetDir), `.${basename(targetDir)}.${tag}.${suffix}`)
}

function rollbackPromotions(promotions: readonly DirectoryPromotion[]): void {
  for (const entry of promotions.toReversed()) {
    if (!entry.swapped) continue
    rmSync(entry.target, { recursive: true, force: true })
    if (entry.hadExisting && existsSync(entry.backup)) {
      renameSync(entry.backup, entry.target)
    }
  }
}

function cleanupStagingDirs(promotions: readonly DirectoryPromotion[]): void {
  for (const entry of promotions) {
    rmSync(entry.staged, { recursive: true, force: true })
    rmSync(entry.backup, { recursive: true, force: true })
  }
}

function promoteDirectoriesAtomically(promotions: readonly DirectoryPromotion[]): void {
  try {
    for (const entry of promotions) {
      mkdirSync(dirname(entry.target), { recursive: true })
      if (existsSync(entry.target)) {
        renameSync(entry.target, entry.backup)
        entry.hadExisting = true
      }
      renameSync(entry.staged, entry.target)
      entry.swapped = true
    }
    for (const entry of promotions) {
      rmSync(entry.backup, { recursive: true, force: true })
    }
  } catch (error) {
    rollbackPromotions(promotions)
    cleanupStagingDirs(promotions)
    throw error
  }
}

function assertDestinationsDisjointAndReal(targets: readonly string[]): void {
  for (const target of targets) assertNoSymlinkPath(target)
  for (let i = 0; i < targets.length; i += 1) {
    for (let j = i + 1; j < targets.length; j += 1) {
      assert.ok(
        isDisjointPath(targets[i]!, targets[j]!),
        `Restore destinations overlap: ${targets[i]} and ${targets[j]}`,
      )
    }
  }
}

function stageNativeRestore(
  snapshotDir: string,
  nativeStage: string,
  spec: FamilySnapshotSpec,
  copy: (source: string, destination: string) => void,
): void {
  if (!spec.native) return
  mkdirSync(nativeStage, { recursive: true })
  for (const file of expectedNativeFileNames(spec)) {
    const target = resolve(nativeStage, file)
    copy(resolve(snapshotDir, "native", file), target)
    if (file === spec.native.executable) chmodSync(target, 0o755)
  }
}

export function restoreProgramSnapshot(
  family: StagedProgramFamily,
  snapshotDirectory: string,
  options: ProgramSnapshotOptions = {},
): readonly string[] {
  const spec = familySnapshotSpecs[family]
  const snapshotDir = resolve(snapshotDirectory)
  const copy = options.copyFile ?? copyTreeFile
  const { rawDir, distDir, publicDir, nativeDir } = resolvedPaths(spec, options)
  const destinations = [rawDir, distDir]
    .concat(spec.recreatePublic ? [publicDir] : [])
    .concat(spec.native && nativeDir ? [nativeDir] : [])
  assertDestinationsDisjointAndReal(destinations)
  const admitted = verifyProgramSnapshot(family, snapshotDir, options)

  const promotions: DirectoryPromotion[] = destinations.map((target) => ({
    staged: uniqueSiblingPath(target, "restore-stage"),
    target,
    backup: uniqueSiblingPath(target, "restore-backup"),
    hadExisting: false,
    swapped: false,
  }))
  const stageOf = (target: string): string =>
    promotions.find((entry) => entry.target === target)!.staged

  try {
    const rawStage = stageOf(rawDir)
    mkdirSync(rawStage, { recursive: true })
    for (const rawFile of expectedRawFileNames(spec)) {
      copy(resolve(snapshotDir, "raw", rawFile), resolve(rawStage, rawFile))
    }

    const distStage = stageOf(distDir)
    mkdirSync(distStage, { recursive: true })
    for (const entry of admitted) {
      const rel = relative("dist", entry)
      copy(resolve(snapshotDir, "dist", rel), resolve(distStage, rel))
    }

    if (spec.recreatePublic) {
      const publicStage = stageOf(publicDir)
      mkdirSync(publicStage, { recursive: true })
      for (const entry of admitted) {
        const rel = relative("dist", entry)
        const source = resolve(distStage, rel)
        const destination = resolve(publicStage, rel)
        copy(source, destination)
        assert.deepEqual(
          readFileSync(destination),
          readFileSync(source),
          `Recreated public/programs asset differs from staged dist/: ${rel}`,
        )
      }
    }

    if (spec.native && nativeDir) {
      stageNativeRestore(snapshotDir, stageOf(nativeDir), spec, copy)
    }
  } catch (error) {
    cleanupStagingDirs(promotions)
    throw error
  }

  promoteDirectoriesAtomically(promotions)
  return admitted
}

export function populateProgramSnapshot(
  family: StagedProgramFamily,
  snapshotDirectory: string,
  options: ProgramSnapshotOptions = {},
): readonly string[] {
  const spec = familySnapshotSpecs[family]
  const snapshotDir = resolve(snapshotDirectory)
  const copy = options.copyFile ?? copyTreeFile
  assertNoSymlinkPath(snapshotDir)
  assertSnapshotDisjoint(snapshotDir, spec, options)
  const { pkgRoot, rawDir, distDir, nativeDir } = resolvedPaths(spec, options)
  const recipeFiles = familyStagedRecipeFiles(family, pkgRoot)
  const distNames = expectedDistFileNames(spec, recipeFiles)

  const promotion: DirectoryPromotion = {
    staged: uniqueSiblingPath(snapshotDir, "populate-stage"),
    target: snapshotDir,
    backup: uniqueSiblingPath(snapshotDir, "populate-backup"),
    hadExisting: false,
    swapped: false,
  }

  let admitted: readonly string[]
  try {
    mkdirSync(resolve(promotion.staged, "raw"), { recursive: true })
    mkdirSync(resolve(promotion.staged, "dist"), { recursive: true })

    for (const rawFile of expectedRawFileNames(spec)) {
      const source = resolve(rawDir, rawFile)
      assertRegularFile(source, `Workspace ${family} raw output ${rawFile}`)
      copy(source, resolve(promotion.staged, "raw", rawFile))
    }
    for (const distName of distNames) {
      const source = resolve(distDir, distName)
      assertRegularFile(source, `Workspace ${family} dist output ${distName}`)
      copy(source, resolve(promotion.staged, "dist", distName))
    }
    if (spec.native && nativeDir) {
      mkdirSync(resolve(promotion.staged, "native"), { recursive: true })
      for (const file of expectedNativeFileNames(spec)) {
        const source = resolve(nativeDir, file)
        assertRegularFile(source, `Workspace ${family} native output ${file}`)
        copy(source, resolve(promotion.staged, "native", file))
      }
    }
    admitted = verifyProgramSnapshot(family, promotion.staged, options)
  } catch (error) {
    cleanupStagingDirs([promotion])
    throw error
  }

  promoteDirectoriesAtomically([promotion])
  return admitted
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const [command, family, snapshotDir] = process.argv.slice(2)
  assert.ok(
    command && family && snapshotDir && isStagedProgramFamily(family),
    `Usage: bun tools/program-staged-cache.ts <${Object.values(STAGED_CACHE_COMMANDS).join("|")}> <${stagedProgramFamilies.join("|")}> <snapshot-dir>`,
  )
  if (command === STAGED_CACHE_COMMANDS.VERIFY) {
    const admitted = verifyProgramSnapshot(family, snapshotDir)
    console.log(`Verified ${family} staged snapshot (${admitted.length} dist files)`)
  } else if (command === STAGED_CACHE_COMMANDS.RESTORE) {
    const admitted = restoreProgramSnapshot(family, snapshotDir)
    console.log(`Restored ${family} staged snapshot (${admitted.length} dist files)`)
  } else if (command === STAGED_CACHE_COMMANDS.POPULATE) {
    const admitted = populateProgramSnapshot(family, snapshotDir)
    console.log(`Populated ${family} staged snapshot (${admitted.length} dist files)`)
  } else {
    throw new Error(`Unknown command: ${command}`)
  }
}
