import assert from "node:assert/strict"
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { programBytesIdentity, verifyWasiGuest } from "@waffle-os/runtime/tooling"
import { verifyProgramImports } from "../../../tools/linked-artifacts.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"
import { sha256 } from "../../../tools/program-locales/patch.ts"
import {
  programLocaleImplementation,
  readProgramLocaleProof,
} from "../../../tools/program-locales/prepare.ts"
import { usesProgramCatalogs } from "../../../tools/program-locales/selection.ts"
import {
  assertDestinationsDisjointAndReal,
  cleanupStagedOnly,
  defaultRemoveDir,
  promoteDirectoriesAtomically,
  uniqueSiblingPath,
  type DirectoryPromotion,
  type PromotionFsOps,
} from "../../../tools/staged-cache/program-cache.ts"
import { packageRoot, programReleaseDirectory } from "./build-config.ts"
import { verifyChecksumLocaleSelection } from "./checksum-artifact.ts"
import { checksumSource } from "./prepare-checksum-source.ts"
import { utilitiesRevision, utilitiesSource } from "./prepare-utilities-source.ts"
import {
  checksumNames,
  coreutilsNames,
  utilityNames,
  verificationOptions,
  type ChecksumName,
} from "./programs.ts"

export interface CoreutilsSnapshotOptions {
  readonly pkgRoot?: string
  readonly releaseDir?: string
  readonly names?: readonly string[]
  readonly verifier?: typeof verifyWasiGuest
  readonly localeProof?: (rawPath: string, name: string) => unknown
  readonly usesLocales?: (name: string) => boolean
  readonly checksumSourceDir?: string
  readonly utilitiesSourceDir?: string
  readonly copyFile?: (source: string, destination: string) => void
  readonly renameDir?: (from: string, to: string) => void
  readonly removeDir?: (target: string) => void
}

const checksumSet = new Set<string>(checksumNames)
const utilitySet = new Set<string>(utilityNames)

function isChecksumName(name: string): name is ChecksumName {
  return checksumSet.has(name)
}

function isDisjoint(first: string, second: string): boolean {
  const a = resolve(first)
  const b = resolve(second)
  return a !== b && !a.startsWith(b + sep) && !b.startsWith(a + sep)
}

function assertRealDirectory(path: string, label: string): void {
  const stat = lstatSync(path)
  assert.ok(stat.isDirectory(), `${label} must be a real directory: ${path}`)
}

function assertRegularFile(path: string, label: string): Buffer {
  const stat = lstatSync(path)
  assert.ok(stat.isFile(), `${label} must be a regular file: ${path}`)
  const bytes = readFileSync(path)
  assert.ok(bytes.length > 0, `${label} is empty: ${path}`)
  return bytes
}

function assertExactRegularFiles(
  directory: string,
  expected: readonly string[],
  label: string,
): void {
  assertRealDirectory(directory, label)
  const actual = readdirSync(directory).toSorted()
  const sortedExpected = expected.toSorted()
  assert.deepEqual(actual, sortedExpected, `${label} inventory mismatch`)
  for (const name of actual) {
    assertRegularFile(resolve(directory, name), `${label} entry ${name}`)
  }
}

/** Staged Coreutils `dist/` entries from `package-artifacts.json` (excluding freshly generated notices). */
export function coreutilsStagedRecipeFiles(pkgRoot = packageRoot): string[] {
  const recipe = JSON.parse(readFileSync(resolve(pkgRoot, "package-artifacts.json"), "utf8")) as {
    files: unknown
  }
  assert.ok(
    Array.isArray(recipe.files) && recipe.files.every((entry) => typeof entry === "string"),
    "package-artifacts.json files must be a string list",
  )
  return recipe.files.filter((entry) => entry !== "dist/THIRD_PARTY_NOTICES.txt")
}

function expectedDistFileNames(recipeFiles: readonly string[]): string[] {
  const names: string[] = []
  for (const entry of recipeFiles) {
    assert.ok(entry.startsWith("dist/"), `Unexpected non-dist Coreutils recipe entry: ${entry}`)
    const rel = entry.slice("dist/".length)
    assert.ok(
      rel.length > 0 && !rel.includes("/"),
      `Unexpected nested Coreutils dist entry: ${entry}`,
    )
    assert.notEqual(
      rel,
      "THIRD_PARTY_NOTICES.txt",
      "Coreutils staged snapshot must not cache notices",
    )
    names.push(rel)
    if (rel.endsWith(".wasm")) names.push(`${rel}.gz`, `${rel}.br`)
  }
  return names
}

function expectedRawFileNames(
  names: readonly string[],
  usesLocales: (name: string) => boolean,
): string[] {
  return names.flatMap((name) =>
    usesLocales(name) ? [`${name}.wasm`, `${name}.wasm.locales.json`] : [`${name}.wasm`],
  )
}

function resolvedPaths(options: CoreutilsSnapshotOptions) {
  const pkgRoot = resolve(options.pkgRoot ?? packageRoot)
  const fixed = options.releaseDir === undefined ? undefined : resolve(options.releaseDir)
  // Each raw guest lives in the release directory of the triple it links.
  const rawDirectory = (name: string) => fixed ?? programReleaseDirectory(name)
  const names = options.names ?? coreutilsNames
  return {
    pkgRoot,
    rawDirectory,
    releaseDirs: Array.from(new Set(names.map(rawDirectory))),
    distDir: resolve(pkgRoot, "dist"),
  }
}

function assertSnapshotDisjoint(snapshotDir: string, options: CoreutilsSnapshotOptions): void {
  const { pkgRoot, releaseDirs, distDir } = resolvedPaths(options)
  for (const workspacePath of [pkgRoot, distDir].concat(releaseDirs)) {
    assert.ok(
      isDisjoint(snapshotDir, workspacePath),
      `Staged snapshot directory ${snapshotDir} must be disjoint from ${workspacePath}`,
    )
  }
}

function parseLocaleSelection(
  rawPath: string,
  name: string,
): {
  implementation: unknown
  ownedSource: unknown
} {
  const proof = readProgramLocaleProof(rawPath, name)
  assert.ok(
    proof &&
      typeof proof === "object" &&
      "selection" in proof &&
      typeof proof.selection === "string",
    `Coreutils locale proof missing selection string: ${name}`,
  )
  const selection: unknown = JSON.parse(proof.selection)
  assert.ok(
    selection &&
      typeof selection === "object" &&
      "implementation" in selection &&
      "ownedSource" in selection,
    `Coreutils locale selection missing required fields: ${name}`,
  )
  return {
    implementation: selection.implementation,
    ownedSource: selection.ownedSource,
  }
}

/** Validates a raw Coreutils guest's locale proof, implementation digest, and owned-source receipt. */
export function verifyLocaleSelectionProof(
  rawPath: string,
  name: string,
  options: Pick<CoreutilsSnapshotOptions, "checksumSourceDir" | "utilitiesSourceDir"> = {},
): void {
  if (isChecksumName(name)) {
    verifyChecksumLocaleSelection(name, rawPath, options.checksumSourceDir ?? checksumSource)
    return
  }
  const selection = parseLocaleSelection(rawPath, name)
  assert.deepEqual(
    selection.implementation,
    programLocaleImplementation(),
    `Coreutils locale implementation changed: ${name}`,
  )
  if (utilitySet.has(name)) {
    const sourceDir = options.utilitiesSourceDir ?? utilitiesSource
    assert.deepEqual(
      selection.ownedSource,
      {
        directory: sourceDir,
        revision: utilitiesRevision,
        receiptSha256: sha256(readFileSync(resolve(sourceDir, "waffle-source.json"))),
      },
      `Utilities locale source receipt changed: ${name}`,
    )
    return
  }
  assert.equal(selection.ownedSource, null, `Unexpected owned locale source for ${name}`)
}

function verifyRawGuest(
  snapshotDir: string,
  name: string,
  options: CoreutilsSnapshotOptions,
): void {
  const verifier = options.verifier ?? verifyWasiGuest
  const usesLocales = options.usesLocales ?? usesProgramCatalogs
  const rawPath = resolve(snapshotDir, "raw", `${name}.wasm`)
  const rawBytes = assertRegularFile(rawPath, `Raw Coreutils guest ${name}`)
  const checks = verificationOptions(name)
  verifier(rawPath, checks)
  if (!options.verifier) {
    verifyProgramImports("coreutils", name, rawPath, "target" in checks ? checks.target : undefined)
  }
  if (usesLocales(name)) {
    const localePath = `${rawPath}.locales.json`
    assertRegularFile(localePath, `Coreutils locale proof ${name}`)
    if (options.localeProof) options.localeProof(rawPath, name)
    else verifyLocaleSelectionProof(rawPath, name, options)
  }
  const receiptPath = resolve(snapshotDir, "dist", `${name}-program.json`)
  const receipt: unknown = JSON.parse(assertRegularFile(receiptPath, `Receipt ${name}`).toString())
  assert.ok(
    receipt && typeof receipt === "object" && "input" in receipt,
    `Coreutils receipt missing input identity: ${name}`,
  )
  assert.deepEqual(
    receipt.input,
    programBytesIdentity(rawBytes),
    `Coreutils raw guest does not match staged receipt input: ${name}`,
  )
}

/**
 * Verifies a disjoint Coreutils staged snapshot in-place before any workspace path is modified.
 */
export function verifyCoreutilsSnapshot(
  snapshotDirectory: string,
  options: CoreutilsSnapshotOptions = {},
): readonly string[] {
  const snapshotDir = resolve(snapshotDirectory)
  assertSnapshotDisjoint(snapshotDir, options)
  assertRealDirectory(snapshotDir, "Coreutils staged snapshot")
  assert.deepEqual(
    readdirSync(snapshotDir).toSorted(),
    ["dist", "raw"],
    "Coreutils staged snapshot root must contain only dist/ and raw/",
  )

  const { pkgRoot } = resolvedPaths(options)
  const names = options.names ?? coreutilsNames
  const usesLocales = options.usesLocales ?? usesProgramCatalogs
  const recipeFiles = coreutilsStagedRecipeFiles(pkgRoot)
  const expectedDistNames = expectedDistFileNames(recipeFiles)
  assertExactRegularFiles(
    resolve(snapshotDir, "raw"),
    expectedRawFileNames(names, usesLocales),
    "Coreutils staged raw/",
  )
  assertExactRegularFiles(resolve(snapshotDir, "dist"), expectedDistNames, "Coreutils staged dist/")

  const admitted = admitProgramArtifacts(snapshotDir, {
    family: "coreutils",
    ...(options.names ? { expectedProgramIds: options.names } : {}),
    requireCompanions: true,
    files: recipeFiles,
  }).files
  const expectedDistPaths = expectedDistNames.map((entry) => `dist/${entry}`).toSorted()
  assert.deepEqual(
    admitted.toSorted(),
    expectedDistPaths,
    "Coreutils admitted dist/ inventory differs from expected recipe closure",
  )
  for (const name of names) verifyRawGuest(snapshotDir, name, options)
  return admitted
}

function copyTreeFile(source: string, destination: string): void {
  mkdirSync(dirname(destination), { recursive: true })
  copyFileSync(source, destination)
}

function verifyStagedCoreutilsRestore(
  snapshotDir: string,
  rawStages: ReadonlyMap<string, string>,
  distStage: string,
  expectedDistNames: readonly string[],
  rawDirectory: (name: string) => string,
  names: readonly string[],
  usesLocales: (name: string) => boolean,
  options: CoreutilsSnapshotOptions,
): void {
  const expectedByRawDir = new Map<string, string[]>()
  for (const name of names) {
    const dir = rawDirectory(name)
    const files = expectedByRawDir.get(dir) ?? []
    files.push(`${name}.wasm`)
    if (usesLocales(name)) files.push(`${name}.wasm.locales.json`)
    expectedByRawDir.set(dir, files)
  }
  for (const [dir, expectedFiles] of expectedByRawDir) {
    const stageDir = rawStages.get(dir)
    assert.ok(stageDir, `Missing staged release dir for ${dir}`)
    assertExactRegularFiles(stageDir, expectedFiles, "Coreutils restore staged raw/")
  }
  assertExactRegularFiles(distStage, expectedDistNames, "Coreutils restore staged dist/")
  const admittedFlat = admitProgramArtifacts(distStage, {
    family: "coreutils",
    ...(options.names ? { expectedProgramIds: options.names } : {}),
    requireCompanions: true,
    files: expectedDistNames,
  }).files
  assert.deepEqual(
    admittedFlat.toSorted(),
    expectedDistNames.toSorted(),
    "Coreutils restore staged dist/ differs from expected recipe closure",
  )
  for (const name of names) {
    const stageRawDir = rawStages.get(rawDirectory(name))!
    const rawPath = resolve(stageRawDir, `${name}.wasm`)
    const rawBytes = assertRegularFile(rawPath, `Coreutils restore staged raw ${name}`)
    if (usesLocales(name)) {
      const stagedLocaleBytes = assertRegularFile(
        `${rawPath}.locales.json`,
        `Coreutils restore staged locale proof ${name}`,
      )
      const snapshotLocaleBytes = assertRegularFile(
        resolve(snapshotDir, "raw", `${name}.wasm.locales.json`),
        `Coreutils snapshot locale proof ${name}`,
      )
      assert.deepEqual(
        stagedLocaleBytes,
        snapshotLocaleBytes,
        `Coreutils restore staged locale proof differs from verified snapshot: ${name}`,
      )
      if (options.localeProof) options.localeProof(rawPath, name)
      else verifyLocaleSelectionProof(rawPath, name, options)
    }
    const receiptPath = resolve(distStage, `${name}-program.json`)
    const receipt: unknown = JSON.parse(
      assertRegularFile(receiptPath, `Coreutils restore staged receipt ${name}`).toString("utf8"),
    )
    assert.ok(
      receipt && typeof receipt === "object" && "input" in receipt,
      `Coreutils restore receipt missing input identity: ${name}`,
    )
    assert.deepEqual(
      receipt.input,
      programBytesIdentity(rawBytes),
      `Coreutils restore raw guest disagrees with staged receipt: ${name}`,
    )
  }
}

/**
 * Verifies a disjoint Coreutils snapshot in-place, stages and verifies all target directories
 * outside the workspace destinations, then promotes all destinations atomically with rollback.
 */
export function restoreCoreutilsSnapshot(
  snapshotDirectory: string,
  options: CoreutilsSnapshotOptions = {},
): readonly string[] {
  const snapshotDir = resolve(snapshotDirectory)
  const copy = options.copyFile ?? copyTreeFile
  const ops: PromotionFsOps = {
    rename: options.renameDir ?? renameSync,
    remove: options.removeDir ?? defaultRemoveDir,
  }
  const { rawDirectory, releaseDirs, distDir } = resolvedPaths(options)
  const destinations = Array.from(releaseDirs).concat([distDir])
  assertDestinationsDisjointAndReal(destinations)
  const admitted = verifyCoreutilsSnapshot(snapshotDir, options)
  const names = options.names ?? coreutilsNames
  const usesLocales = options.usesLocales ?? usesProgramCatalogs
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
    for (const dir of releaseDirs) {
      const stageDir = stageOf(dir)
      mkdirSync(stageDir, { recursive: true })
      rawStages.set(dir, stageDir)
    }
    const distStage = stageOf(distDir)
    mkdirSync(distStage, { recursive: true })

    for (const name of names) {
      const stageRawDir = rawStages.get(rawDirectory(name))!
      const rawDest = resolve(stageRawDir, `${name}.wasm`)
      copy(resolve(snapshotDir, "raw", `${name}.wasm`), rawDest)
      if (!usesLocales(name)) continue
      copy(resolve(snapshotDir, "raw", `${name}.wasm.locales.json`), `${rawDest}.locales.json`)
    }
    for (const rel of distNames) {
      copy(resolve(snapshotDir, "dist", rel), resolve(distStage, rel))
    }

    verifyStagedCoreutilsRestore(
      snapshotDir,
      rawStages,
      distStage,
      distNames,
      rawDirectory,
      names,
      usesLocales,
      options,
    )
  } catch (error) {
    cleanupStagedOnly(promotions, ops)
    throw error
  }

  promoteDirectoriesAtomically(promotions, ops)
  return admitted
}

/** Copies verified workspace Coreutils outputs into a clean disjoint snapshot directory. */
export function populateCoreutilsSnapshot(
  snapshotDirectory: string,
  options: CoreutilsSnapshotOptions = {},
): readonly string[] {
  const snapshotDir = resolve(snapshotDirectory)
  assertSnapshotDisjoint(snapshotDir, options)
  const { pkgRoot, rawDirectory, distDir } = resolvedPaths(options)
  const names = options.names ?? coreutilsNames
  const usesLocales = options.usesLocales ?? usesProgramCatalogs
  const recipeFiles = coreutilsStagedRecipeFiles(pkgRoot)
  const expectedDistNames = expectedDistFileNames(recipeFiles)

  rmSync(snapshotDir, { recursive: true, force: true })
  mkdirSync(resolve(snapshotDir, "raw"), { recursive: true })
  mkdirSync(resolve(snapshotDir, "dist"), { recursive: true })
  try {
    for (const name of names) {
      const rawSource = resolve(rawDirectory(name), `${name}.wasm`)
      assertRegularFile(rawSource, `Workspace raw Coreutils guest ${name}`)
      copyTreeFile(rawSource, resolve(snapshotDir, "raw", `${name}.wasm`))
      if (!usesLocales(name)) continue
      const localeSource = `${rawSource}.locales.json`
      assertRegularFile(localeSource, `Workspace Coreutils locale proof ${name}`)
      copyTreeFile(localeSource, resolve(snapshotDir, "raw", `${name}.wasm.locales.json`))
    }
    for (const rel of expectedDistNames) {
      const distSource = resolve(distDir, rel)
      assertRegularFile(distSource, `Workspace Coreutils dist asset ${rel}`)
      copyTreeFile(distSource, resolve(snapshotDir, "dist", rel))
    }
    return verifyCoreutilsSnapshot(snapshotDir, options)
  } catch (error) {
    rmSync(snapshotDir, { recursive: true, force: true })
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [action, directory] = process.argv.slice(2)
  assert.ok(
    (action === "populate" || action === "restore" || action === "verify") && directory,
    "Usage: bun scripts/staged-cache.ts populate|restore|verify <SNAPSHOT_DIR>",
  )
  if (action === "populate") {
    const files = populateCoreutilsSnapshot(directory)
    console.log(`Populated and verified Coreutils staged snapshot (${files.length} dist files)`)
  } else if (action === "restore") {
    const files = restoreCoreutilsSnapshot(directory)
    console.log(`Verified and restored Coreutils staged snapshot (${files.length} dist files)`)
  } else {
    const files = verifyCoreutilsSnapshot(directory)
    console.log(`Verified Coreutils staged snapshot (${files.length} dist files)`)
  }
}
