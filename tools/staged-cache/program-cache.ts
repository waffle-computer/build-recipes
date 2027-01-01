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
import { findLinkedRoute, guestVerification, verifyProgramImports } from "../linked-artifacts.ts"
import { admitProgramArtifacts } from "../program-admission.ts"
import { readProgramLocaleProof } from "../program-locales/prepare.ts"
import {
  BASH_PROGRAM_ID,
  BTOP_PROGRAM_ID,
  CANONICAL_PROGRAMS,
  DASH_PROGRAM_ID,
  DIFFUTILS_PROGRAM_IDS,
  FAMILY,
  HOSTCTL_PROGRAM_ID,
  INIT_PROGRAM_ID,
  STRINGS_PROGRAM_ID,
} from "../release-schema.ts"
import { assertNoSymlinkPath } from "../runtime-bootstrap.ts"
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
} from "./snapshot.ts"

export const STAGED_CACHE_COMMANDS = {
  VERIFY: "verify",
  RESTORE: "restore",
  POPULATE: "populate",
} as const

export interface RawProgramSpec {
  readonly name: string
  readonly rawFile: string
  readonly workspaceRawDir?: string
  readonly workspaceRawFile?: string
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
  readonly renameDir?: (from: string, to: string) => void
  readonly removeDir?: (target: string) => void
}

const workspaceRoot = resolve(import.meta.dirname, "../..")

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
  [FAMILY.BASH]: {
    family: FAMILY.BASH,
    packageDir: `packages/${FAMILY.BASH}`,
    rawDir: `.build/${FAMILY.BASH}/wasm32-wasip1/release`,
    rawPrograms: [{ name: BASH_PROGRAM_ID, rawFile: `${BASH_PROGRAM_ID}.wasm` }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt", "dist/bash.source.json"],
    recreatePublic: false,
    native: {
      directory: `packages/${FAMILY.BASH}/.build/native`,
      executable: BASH_PROGRAM_ID,
      receipt: `${BASH_PROGRAM_ID}.json`,
    },
  },
  [FAMILY.BINUTILS]: {
    family: FAMILY.BINUTILS,
    packageDir: `packages/${FAMILY.BINUTILS}`,
    rawDir: `packages/${FAMILY.BINUTILS}/.build`,
    rawPrograms: [{ name: STRINGS_PROGRAM_ID, rawFile: `${STRINGS_PROGRAM_ID}.wasm` }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.BTOP]: {
    family: FAMILY.BTOP,
    packageDir: `packages/${FAMILY.BTOP}`,
    rawDir: `packages/${FAMILY.BTOP}/.build`,
    rawPrograms: [
      { name: BTOP_PROGRAM_ID, rawFile: `${BTOP_PROGRAM_ID}.wasm`, target: WASI_THREADS_TARGET },
    ],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.FASTFETCH]: {
    family: FAMILY.FASTFETCH,
    packageDir: "packages/fastfetch",
    rawDir: "packages/fastfetch/.build",
    rawPrograms: [{ name: FAMILY.FASTFETCH, rawFile: "fastfetch.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.FILE]: {
    family: FAMILY.FILE,
    packageDir: "packages/file",
    rawDir: "packages/file/.build",
    rawPrograms: [{ name: FAMILY.FILE, rawFile: "file.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.GZIP]: {
    family: FAMILY.GZIP,
    packageDir: "packages/gzip",
    rawDir: "packages/gzip/.build",
    rawPrograms: [{ name: FAMILY.GZIP, rawFile: "gzip.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.DASH]: {
    family: FAMILY.DASH,
    packageDir: `packages/${FAMILY.DASH}`,
    rawDir: `.build/${FAMILY.DASH}/wasm32-wasip1/release`,
    rawPrograms: [{ name: DASH_PROGRAM_ID, rawFile: `${DASH_PROGRAM_ID}.wasm` }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt", "dist/dash.source.json"],
    recreatePublic: false,
    native: {
      directory: `packages/${FAMILY.DASH}/.build/native`,
      executable: DASH_PROGRAM_ID,
      receipt: `${DASH_PROGRAM_ID}.json`,
    },
  },
  diffutils: {
    family: "diffutils",
    packageDir: "packages/diffutils",
    rawDir: "packages/diffutils/.build/raw",
    rawPrograms: DIFFUTILS_PROGRAM_IDS.map((name) => ({ name, rawFile: name })),
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  findutils: {
    family: "findutils",
    packageDir: "packages/findutils",
    rawDir: "packages/findutils/.build",
    rawPrograms: [
      { name: "find", rawFile: "find.wasm" },
      { name: "xargs", rawFile: "xargs.wasm" },
    ],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  "git-wasi": {
    family: "git-wasi",
    packageDir: "packages/git-wasi",
    rawDir: ".build/git-wasi/wasm32-wasip1-threads/release",
    rawPrograms: [{ name: "git", rawFile: "git.wasm", target: WASI_THREADS_TARGET }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt", "dist/git.source.json"],
    recreatePublic: false,
    native: {
      directory: "packages/git-wasi/.build/native",
      executable: "git",
      receipt: "git.json",
    },
  },
  [FAMILY.GREP]: {
    family: FAMILY.GREP,
    packageDir: "packages/grep",
    rawDir: "packages/grep/.build",
    rawPrograms: [{ name: FAMILY.GREP, rawFile: "grep.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.HOSTCTL]: {
    family: FAMILY.HOSTCTL,
    packageDir: `packages/${FAMILY.HOSTCTL}`,
    rawDir: `.build/${FAMILY.HOSTCTL}/wasm32-wasip1/release`,
    rawPrograms: [{ name: HOSTCTL_PROGRAM_ID, rawFile: `${HOSTCTL_PROGRAM_ID}.wasm` }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.INIT]: {
    family: FAMILY.INIT,
    packageDir: `packages/${FAMILY.INIT}`,
    rawDir: `.build/${FAMILY.INIT}/wasm32-wasip1/release`,
    rawPrograms: [{ name: INIT_PROGRAM_ID, rawFile: `${INIT_PROGRAM_ID}.wasm` }],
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
  [FAMILY.LESS]: {
    family: FAMILY.LESS,
    packageDir: "packages/less",
    rawDir: "packages/less/.build",
    rawPrograms: [
      { name: FAMILY.LESS, rawFile: "less.wasm" },
      { name: "lessecho", rawFile: "lessecho.wasm" },
    ],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.LIBARCHIVE]: {
    family: FAMILY.LIBARCHIVE,
    packageDir: "packages/libarchive",
    rawDir: "packages/libarchive/.build",
    rawPrograms: CANONICAL_PROGRAMS[FAMILY.LIBARCHIVE].map((name) => ({
      name,
      rawFile: `${name}.wasm`,
    })),
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.MAKE]: {
    family: FAMILY.MAKE,
    packageDir: "packages/make",
    rawDir: "packages/make/.build",
    rawPrograms: [{ name: FAMILY.MAKE, rawFile: "make.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.PATCH]: {
    family: FAMILY.PATCH,
    packageDir: "packages/patch",
    rawDir: "packages/patch/.build",
    rawPrograms: [{ name: FAMILY.PATCH, rawFile: "patch.wasm" }],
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
      {
        name: "rg-threads",
        rawFile: "rg-threads.wasm",
        workspaceRawDir: ".build/ripgrep/wasm32-wasip1-threads/release",
        workspaceRawFile: "rg.wasm",
        target: WASI_THREADS_TARGET,
      },
    ],
    usesLocales: false,
    excludedDistFiles: ["dist/rg.NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.SED]: {
    family: FAMILY.SED,
    packageDir: "packages/sed",
    rawDir: "packages/sed/.build",
    rawPrograms: [{ name: FAMILY.SED, rawFile: "sed.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.SQLITE3]: {
    family: FAMILY.SQLITE3,
    packageDir: `packages/${FAMILY.SQLITE3}`,
    rawDir: `packages/${FAMILY.SQLITE3}/.build`,
    rawPrograms: [{ name: FAMILY.SQLITE3, rawFile: `${FAMILY.SQLITE3}.wasm` }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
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
  [FAMILY.TREE]: {
    family: FAMILY.TREE,
    packageDir: "packages/tree",
    rawDir: "packages/tree/.build",
    rawPrograms: [{ name: FAMILY.TREE, rawFile: "tree.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.UTIL_LINUX]: {
    family: FAMILY.UTIL_LINUX,
    packageDir: "packages/util-linux",
    rawDir: "packages/util-linux/.build",
    rawPrograms: [
      { name: "column", rawFile: "column.wasm" },
      { name: "rev", rawFile: "rev.wasm" },
    ],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.XAN]: {
    family: FAMILY.XAN,
    packageDir: "packages/xan",
    rawDir: "packages/xan/.build",
    rawPrograms: [{ name: FAMILY.XAN, rawFile: "xan.wasm", target: WASI_THREADS_TARGET }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
  [FAMILY.YQ]: {
    family: FAMILY.YQ,
    packageDir: "packages/yq",
    rawDir: "packages/yq/.build",
    rawPrograms: [{ name: FAMILY.YQ, rawFile: "yq.wasm" }],
    usesLocales: false,
    excludedDistFiles: ["dist/THIRD_PARTY_NOTICES.txt"],
    recreatePublic: false,
  },
}

function rawProgramWorkspaceLocation(
  root: string,
  defaultRawDir: string,
  program: RawProgramSpec,
): { readonly dir: string; readonly fileName: string } {
  return {
    dir: program.workspaceRawDir ? resolve(root, program.workspaceRawDir) : defaultRawDir,
    fileName: program.workspaceRawFile ?? program.rawFile,
  }
}

function resolvedPaths(spec: FamilySnapshotSpec, options: ProgramSnapshotOptions) {
  const root = resolve(options.root ?? workspaceRoot)
  const pkgRoot = resolve(options.pkgRoot ?? resolve(root, spec.packageDir))
  const rawDir = resolve(options.rawDir ?? resolve(root, spec.rawDir))
  const rawDirs = Array.from(
    new Set(
      spec.rawPrograms.map((program) => rawProgramWorkspaceLocation(root, rawDir, program).dir),
    ),
  )
  const nativeDir = spec.native
    ? resolve(options.nativeDir ?? resolve(root, spec.native.directory))
    : undefined
  return {
    root,
    pkgRoot,
    rawDir,
    rawDirs,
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
  const { pkgRoot, rawDirs, distDir, publicDir, nativeDir } = resolvedPaths(spec, options)
  const paths = [pkgRoot, distDir, publicDir].concat(rawDirs).concat(nativeDir ? [nativeDir] : [])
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
  const orderedNames = Array.from(names)
  orderedNames.sort()
  return orderedNames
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
  rawRoot: string,
  distRoot: string,
  spec: FamilySnapshotSpec,
  program: RawProgramSpec,
  options: ProgramSnapshotOptions,
  rawFileOverride?: string,
): void {
  const verifier = options.verifier ?? verifyWasiGuest
  const localeVerifier =
    options.localeVerifier ??
    ((rawPath: string, programName: string) => {
      readProgramLocaleProof(rawPath, programName)
    })
  const rawPath = resolve(rawRoot, rawFileOverride ?? program.rawFile)
  const rawBytes = assertRegularFile(rawPath, `Raw ${spec.family} guest ${program.name}`)
  const route = findLinkedRoute(spec.family, program.name, program.target)
  assert.ok(route, `Missing route for ${spec.family}/${program.name}`)
  if (!route.packedMaximumPages) verifier(rawPath, guestVerification(route))
  if (!options.verifier) {
    verifyProgramImports(spec.family, program.name, rawPath, program.target)
  }
  if (spec.usesLocales) {
    assertRegularFile(`${rawPath}.locales.json`, `${spec.family} locale proof ${program.name}`)
    localeVerifier(rawPath, program.name, spec.family)
  }
  const receiptPath = resolve(distRoot, `${program.name}-program.json`)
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

function verifyNativeOutputs(nativeRoot: string, spec: FamilySnapshotSpec): void {
  if (!spec.native) return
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
  const rawRoot = resolve(snapshotDir, "raw")
  const distRoot = resolve(snapshotDir, "dist")
  assertExactRegularFiles(rawRoot, expectedRawFileNames(spec), `${family} staged raw/`)
  assertExactRegularFiles(distRoot, expectedDistNames, `${family} staged dist/`)

  const admitted = admitProgramArtifacts(snapshotDir, {
    family,
    recipeRoot: pkgRoot,
    requireCompanions: true,
    files: recipeFiles,
  }).files
  const expectedDistPaths = expectedDistNames.map((entry) => `dist/${entry}`).toSorted()
  assert.deepEqual(
    admitted.toSorted(),
    expectedDistPaths,
    `${family} admitted dist/ inventory differs from expected recipe closure`,
  )
  for (const program of spec.rawPrograms) {
    verifyRawProgram(rawRoot, distRoot, spec, program, options)
  }
  if (spec.native) verifyNativeOutputs(resolve(snapshotDir, "native"), spec)
  return admitted
}

export type DirectoryPromotion = {
  readonly staged: string
  readonly target: string
  readonly backup: string
  movedOriginal: boolean
  swapped: boolean
}

export interface PromotionFsOps {
  readonly rename: (from: string, to: string) => void
  readonly remove: (target: string) => void
}

export function defaultRemoveDir(target: string): void {
  rmSync(target, { recursive: true, force: true })
}

export function uniqueSiblingPath(targetDir: string, tag: string): string {
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  return resolve(dirname(targetDir), `.${basename(targetDir)}.${tag}.${suffix}`)
}

function swapSinglePromotion(entry: DirectoryPromotion, ops: PromotionFsOps): void {
  mkdirSync(dirname(entry.target), { recursive: true })
  if (existsSync(entry.target)) {
    ops.rename(entry.target, entry.backup)
    entry.movedOriginal = true
  }
  ops.rename(entry.staged, entry.target)
  entry.swapped = true
}

function rollbackSinglePromotion(entry: DirectoryPromotion, ops: PromotionFsOps): void {
  if (entry.swapped) ops.remove(entry.target)
  if (entry.movedOriginal && existsSync(entry.backup)) {
    ops.rename(entry.backup, entry.target)
  }
  if (existsSync(entry.staged)) ops.remove(entry.staged)
}

function rollbackPromotions(promotions: readonly DirectoryPromotion[], ops: PromotionFsOps): void {
  for (const entry of promotions.toReversed()) {
    rollbackSinglePromotion(entry, ops)
  }
}

export function cleanupStagedOnly(
  promotions: readonly DirectoryPromotion[],
  ops: PromotionFsOps,
): void {
  for (const entry of promotions) {
    if (existsSync(entry.staged)) ops.remove(entry.staged)
  }
}

function cleanupCommittedBackups(
  promotions: readonly DirectoryPromotion[],
  ops: PromotionFsOps,
): void {
  const failures: unknown[] = []
  for (const entry of promotions) {
    if (!entry.movedOriginal || !existsSync(entry.backup)) continue
    try {
      ops.remove(entry.backup)
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      "Committed staged outputs but failed to remove one or more backup directories",
    )
  }
}

export function promoteDirectoriesAtomically(
  promotions: readonly DirectoryPromotion[],
  ops: PromotionFsOps,
): void {
  try {
    for (const entry of promotions) swapSinglePromotion(entry, ops)
  } catch (error) {
    rollbackPromotions(promotions, ops)
    throw error
  }
  // Post-commit cleanup is strictly separated from rollback: once all swaps
  // succeed, committed outputs must never be undone or deleted.
  cleanupCommittedBackups(promotions, ops)
}

export function assertDestinationsDisjointAndReal(targets: readonly string[]): void {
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

function copyCheckedFiles(
  sourceRoot: string,
  destinationRoot: string,
  fileNames: readonly string[],
  label: string,
  copy: (source: string, destination: string) => void,
): void {
  mkdirSync(destinationRoot, { recursive: true })
  for (const file of fileNames) {
    const source = resolve(sourceRoot, file)
    assertRegularFile(source, `${label} ${file}`)
    copy(source, resolve(destinationRoot, file))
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

function stagePublicRestore(
  distStage: string,
  publicStage: string,
  distNames: readonly string[],
  copy: (source: string, destination: string) => void,
): void {
  mkdirSync(publicStage, { recursive: true })
  for (const rel of distNames) {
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

function verifyStagedRestoreTargets(
  family: StagedProgramFamily,
  spec: FamilySnapshotSpec,
  expectedDistNames: readonly string[],
  root: string,
  defaultRawDir: string,
  staged: {
    readonly rawStages: ReadonlyMap<string, string>
    readonly distStage: string
    readonly publicStage?: string
    readonly nativeStage?: string
  },
  options: ProgramSnapshotOptions,
): void {
  const expectedByRawDir = new Map<string, string[]>()
  for (const program of spec.rawPrograms) {
    const loc = rawProgramWorkspaceLocation(root, defaultRawDir, program)
    const files = expectedByRawDir.get(loc.dir) ?? []
    files.push(loc.fileName)
    if (spec.usesLocales) files.push(`${loc.fileName}.locales.json`)
    expectedByRawDir.set(loc.dir, files)
  }
  for (const [dir, expectedFiles] of expectedByRawDir) {
    const stageDir = staged.rawStages.get(dir)
    assert.ok(stageDir, `Missing raw stage directory for ${dir}`)
    assertExactRegularFiles(stageDir, expectedFiles.toSorted(), `${family} staged raw/`)
  }
  assertExactRegularFiles(staged.distStage, expectedDistNames, `${family} staged dist/`)
  const { pkgRoot } = resolvedPaths(spec, options)
  const admittedFlat = admitProgramArtifacts(staged.distStage, {
    family,
    recipeRoot: pkgRoot,
    requireCompanions: true,
    files: expectedDistNames,
  }).files
  assert.deepEqual(
    admittedFlat.toSorted(),
    expectedDistNames.toSorted(),
    `${family} staged restore dist/ differs from expected recipe closure`,
  )
  for (const program of spec.rawPrograms) {
    const loc = rawProgramWorkspaceLocation(root, defaultRawDir, program)
    const stageDir = staged.rawStages.get(loc.dir)!
    verifyRawProgram(stageDir, staged.distStage, spec, program, options, loc.fileName)
  }
  if (staged.nativeStage) verifyNativeOutputs(staged.nativeStage, spec)
  if (!staged.publicStage) return
  assertExactRegularFiles(staged.publicStage, expectedDistNames, `${family} staged public/`)
  for (const rel of expectedDistNames) {
    assert.deepEqual(
      readFileSync(resolve(staged.publicStage, rel)),
      readFileSync(resolve(staged.distStage, rel)),
      `Staged public/programs asset differs from staged dist/: ${rel}`,
    )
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
  const ops: PromotionFsOps = {
    rename: options.renameDir ?? renameSync,
    remove: options.removeDir ?? defaultRemoveDir,
  }
  const { root, rawDir, rawDirs, distDir, publicDir, nativeDir } = resolvedPaths(spec, options)
  const destinations = rawDirs
    .concat([distDir])
    .concat(spec.recreatePublic ? [publicDir] : [])
    .concat(spec.native && nativeDir ? [nativeDir] : [])
  assertDestinationsDisjointAndReal(destinations)
  const admitted = verifyProgramSnapshot(family, snapshotDir, options)
  const distNames = admitted.map((entry) => relative("dist", entry)).toSorted()

  const promotions: DirectoryPromotion[] = destinations.map((target) => ({
    staged: uniqueSiblingPath(target, "restore-stage"),
    target,
    backup: uniqueSiblingPath(target, "restore-backup"),
    movedOriginal: false,
    swapped: false,
  }))
  const stageOf = (target: string): string =>
    promotions.find((entry) => entry.target === target)!.staged

  try {
    const rawStages = new Map<string, string>()
    for (const dir of rawDirs) {
      const stageDir = stageOf(dir)
      mkdirSync(stageDir, { recursive: true })
      rawStages.set(dir, stageDir)
    }
    for (const program of spec.rawPrograms) {
      const loc = rawProgramWorkspaceLocation(root, rawDir, program)
      const stageDir = rawStages.get(loc.dir)!
      const srcRaw = resolve(snapshotDir, "raw", program.rawFile)
      assertRegularFile(srcRaw, `Snapshot raw ${program.name}`)
      copy(srcRaw, resolve(stageDir, loc.fileName))
      if (!spec.usesLocales) continue
      const srcLocale = resolve(snapshotDir, "raw", `${program.rawFile}.locales.json`)
      assertRegularFile(srcLocale, `Snapshot locale proof ${program.name}`)
      copy(srcLocale, resolve(stageDir, `${loc.fileName}.locales.json`))
    }

    const distStage = stageOf(distDir)
    const publicStage = spec.recreatePublic ? stageOf(publicDir) : undefined
    const nativeStage = spec.native && nativeDir ? stageOf(nativeDir) : undefined

    copyCheckedFiles(resolve(snapshotDir, "dist"), distStage, distNames, "dist", copy)
    if (publicStage) stagePublicRestore(distStage, publicStage, distNames, copy)
    if (nativeStage) stageNativeRestore(snapshotDir, nativeStage, spec, copy)

    verifyStagedRestoreTargets(
      family,
      spec,
      distNames,
      root,
      rawDir,
      { rawStages, distStage, publicStage, nativeStage },
      options,
    )
  } catch (error) {
    cleanupStagedOnly(promotions, ops)
    throw error
  }

  promoteDirectoriesAtomically(promotions, ops)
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
  const ops: PromotionFsOps = {
    rename: options.renameDir ?? renameSync,
    remove: options.removeDir ?? defaultRemoveDir,
  }
  assertNoSymlinkPath(snapshotDir)
  assertSnapshotDisjoint(snapshotDir, spec, options)
  const { root, pkgRoot, rawDir, distDir, nativeDir } = resolvedPaths(spec, options)
  const recipeFiles = familyStagedRecipeFiles(family, pkgRoot)
  const distNames = expectedDistFileNames(spec, recipeFiles)

  const promotion: DirectoryPromotion = {
    staged: uniqueSiblingPath(snapshotDir, "populate-stage"),
    target: snapshotDir,
    backup: uniqueSiblingPath(snapshotDir, "populate-backup"),
    movedOriginal: false,
    swapped: false,
  }

  let admitted: readonly string[]
  try {
    const rawStage = resolve(promotion.staged, "raw")
    mkdirSync(rawStage, { recursive: true })
    for (const program of spec.rawPrograms) {
      const loc = rawProgramWorkspaceLocation(root, rawDir, program)
      const srcRaw = resolve(loc.dir, loc.fileName)
      assertRegularFile(srcRaw, `Workspace ${family} raw output ${program.name}`)
      copy(srcRaw, resolve(rawStage, program.rawFile))
      if (!spec.usesLocales) continue
      const srcLocale = `${srcRaw}.locales.json`
      assertRegularFile(srcLocale, `Workspace ${family} locale proof ${program.name}`)
      copy(srcLocale, resolve(rawStage, `${program.rawFile}.locales.json`))
    }
    copyCheckedFiles(
      distDir,
      resolve(promotion.staged, "dist"),
      distNames,
      `Workspace ${family} dist output`,
      copy,
    )
    if (spec.native && nativeDir) {
      copyCheckedFiles(
        nativeDir,
        resolve(promotion.staged, "native"),
        expectedNativeFileNames(spec),
        `Workspace ${family} native output`,
        copy,
      )
    }
    admitted = verifyProgramSnapshot(family, promotion.staged, options)
  } catch (error) {
    cleanupStagedOnly([promotion], ops)
    throw error
  }

  promoteDirectoriesAtomically([promotion], ops)
  return admitted
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const [command, family, snapshotDir] = process.argv.slice(2)
  assert.ok(
    command && family && snapshotDir && isStagedProgramFamily(family),
    `Usage: bun tools/staged-cache/program-cache.ts <${Object.values(STAGED_CACHE_COMMANDS).join("|")}> <${stagedProgramFamilies.join("|")}> <snapshot-dir>`,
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
