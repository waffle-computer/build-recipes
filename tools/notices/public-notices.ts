import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { readCommitBlobs } from "../program-source-archive.ts"
import {
  CANONICAL_FAMILIES,
  expectedAssetBase,
  FAMILY,
  type KnownFamily,
} from "../release-schema.ts"
import { isRustFamily, requiredSourceInputsForFamily } from "../staged-cache/program-key.ts"
import { downloadedSourcesForFamily } from "./downloaded-sources.ts"

const SOURCE_SUMS = "SOURCE-SHA256SUMS"

/** The commit whose recipes built the programs, and the release that they are for. */
export interface ReleasedSource {
  readonly repoRoot: string
  readonly sourceCommit: string
  readonly releaseTag?: string | undefined
}

function isNoticesFile(path: string): boolean {
  const base = basename(path)
  return base === "THIRD_PARTY_NOTICES.txt" || base.endsWith(".NOTICES.txt")
}

/** The name in a release of a file that a family's package admits. */
export function publicFilename(family: KnownFamily, path: string): string {
  return isNoticesFile(path) ? `${family}-NOTICES.txt` : basename(path)
}

const PYTHON_TREE = `packages/${FAMILY.PYTHON}`
const CPYTHON_PROVENANCE = `${PYTHON_TREE}/third-party/cpython/provenance.json`
/** CPython's provenance has a list of patches for each of its two builds. */
const CPYTHON_PATCHES = {
  [FAMILY.PYTHON]: "appliedPatches",
  [FAMILY.BLENDER]: "threadedHostPatches",
} as const

type CpythonFamily = keyof typeof CPYTHON_PATCHES
type CpythonProvenance = Readonly<
  Record<(typeof CPYTHON_PATCHES)[CpythonFamily], readonly { readonly path: string }[]>
>

function hasCpython(family: KnownFamily): family is CpythonFamily {
  return family in CPYTHON_PATCHES
}

/** The patches in a family's own programs. The archive also has those of packages it only needs to build. */
export function appliedPatches(family: KnownFamily, source: ReleasedSource): readonly string[] {
  const { repoRoot, sourceCommit } = source
  const others = new Set(CANONICAL_FAMILIES.filter((name) => name !== family).map(packageTree))
  const trees = requiredSourceInputsForFamily(family).requiredTrees.filter(
    (tree) => tree !== PYTHON_TREE && !others.has(tree),
  )
  const own = readCommitBlobs(repoRoot, sourceCommit, trees)
    .map((blob) => blob.path)
    .filter((path) => path.endsWith(".patch"))
  if (!hasCpython(family)) return own
  const text = readFileSync(resolve(repoRoot, CPYTHON_PROVENANCE), "utf8")
  const cpython = (JSON.parse(text) as CpythonProvenance)[CPYTHON_PATCHES[family]]
  return own.concat(cpython.map((patch) => `${PYTHON_TREE}/${patch.path}`))
}

function packageTree(family: KnownFamily): string {
  return `packages/${family}`
}

function listed(lines: readonly string[]): string {
  return lines.map((line) => `- ${line}\n`).join("")
}

/** The GPL wants every changed program to say that it was changed, and when. */
function changeStatement(family: KnownFamily, source: ReleasedSource): string {
  const patches = appliedPatches(family, source)
  if (patches.length === 0) return ""
  const date = execFileSync("git", ["show", "-s", "--format=%cs", source.sourceCommit], {
    cwd: source.repoRoot,
    encoding: "utf8",
  }).trim()
  return `
These programs are changed from the upstream releases by the patches below. ${date} is the day of
the recipes that they were built with. A patch can be older.
${listed(patches)}`
}

/** What the source archive holds of the upstream programs, and where its recipe gets the rest. */
function sourceContents(family: KnownFamily, repoRoot: string): string {
  const downloads = downloadedSourcesForFamily(family, repoRoot)
  const shared = "the build recipe and the source of the C library"
  const crates = isRustFamily(family)
    ? "Cargo downloads the Rust crates. Their Cargo.lock names each one and where it comes from.\n"
    : ""
  if (downloads.length === 0) {
    return `It has the source of the programs, every change to it, ${shared}.\n${crates}`
  }
  return `It has every change to the upstream source, ${shared}.
The recipe downloads this upstream source, which is pinned:
${listed(downloads)}${crates}`
}

/**
 * Where someone who has a program and its notices finds its source, and what was changed in it.
 * The notices can't name the archive itself, because its name has a hash over them.
 */
export function sourceDirections(family: KnownFamily, source: ReleasedSource): string {
  const { releaseTag, repoRoot } = source
  const sums = releaseTag ? `${expectedAssetBase(releaseTag)}${SOURCE_SUMS}` : SOURCE_SUMS
  return `# Source code

The source archive of these programs is published next to them, free of charge. It is the file
${family}-source-<SHA-256>.tar.gz. Its full name is in
${sums}
${sourceContents(family, repoRoot)}REBUILDING.md inside tells how to build the programs again, and where the source is of the code that
the compilers and our tools add.
${changeStatement(family, source)}
`
}

/** Whoever has a program's notices must be able to find its source and our changes to it. */
export function assertNoticesNameSource(
  family: KnownFamily,
  notices: string,
  source: ReleasedSource,
): void {
  assert.ok(
    notices.startsWith(sourceDirections(family, source)),
    `${family}-NOTICES.txt does not open with the source and the changes of release ${String(source.releaseTag)}`,
  )
}

/** The bytes in a release of a file that a family's package admits. */
export function publicBytes(
  family: KnownFamily,
  path: string,
  bytes: Uint8Array,
  source: ReleasedSource,
): Uint8Array {
  if (!isNoticesFile(path)) return bytes
  return Buffer.concat([Buffer.from(sourceDirections(family, source)), bytes])
}
