import assert from "node:assert/strict"
import {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join, relative, resolve } from "node:path"
import type { CompileTrace } from "./compile-trace.ts"
import { noticeSections } from "./compiled-notices.ts"
import {
  generatorInputs,
  isGeneratedFile,
  NO_GENERATED_FILES,
  parseGeneratedFiles,
  updateGeneratedFiles,
  type GeneratedFiles,
} from "./generated-files.ts"
import { assertNonEmptyString, assertPlainObject, parseStrictJson } from "../json-strict.ts"
import {
  licenseFilesCovering,
  licenseFileSections,
  NO_LICENSE_FILES,
  parseLicenseFiles,
  updateLicenseFiles,
  verifyLicenseFiles,
  type LicenseFiles,
} from "./license-files.ts"
import { FAMILY } from "../release-schema.ts"
import { parseUnshippedNotices, sourceFileNotices, type UnshippedNotices } from "./input-notices.ts"
import { formatNoticeSections } from "./source-notices.ts"

/**
 * Which files of a C upstream a package compiles, and the notices those files carry. Two tracked
 * files hold both: `compiled-sources.json` lists the files a traced build read and the license
 * files that cover them, and `compiled-notices.txt` has the text of those license files and every
 * distinct copyright or license notice in the compiled ones and in those they are generated from.
 *
 * Preparing the source fails unless the notices still match it, and building fails when the
 * compiler reads a file the list lacks. `scripts/record-compiled-sources.ts` rewrites both.
 */
export interface CompiledSources {
  /** Archive digest, or source revision, the list was recorded from. */
  readonly pin: string
  /** Paths inside the upstream source. */
  readonly files: readonly string[]
  /** Paths of other files that compiled ones are generated from. A C family has `generated`. */
  readonly inputs?: readonly string[]
  readonly unshippedNotices?: UnshippedNotices
  /**
   * Where the files the build writes before compiling them come from, with `#` for each number in
   * a name. Each name starts with `<source>` for a root, `<working directory>` for a header logged
   * relative to where the compiler ran, or the base of its trace location. A static library has
   * none: its build traces the notices of generated files instead.
   */
  readonly generated?: GeneratedFiles
  readonly licenses: LicenseFiles
}

/** The list of a C family, whose build is checked with a compile trace. */
export interface TracedSources extends CompiledSources {
  /** Where builds keep the copies of the source they compile, as trace locations. */
  readonly roots: readonly string[]
  readonly generated: GeneratedFiles
}

export interface CompiledUpstream {
  readonly name: string
  /** Where the two tracked files live. */
  readonly directory: string
  /** Upstream files and folders that data beside the program is made from. No compiler reads them. */
  readonly data?: readonly string[]
  /** The command that rewrites them. */
  readonly recordCommand: string
  /** When set, preparing the source copies it here for the recorder instead of checking it. */
  readonly recordDirectory?: string
}

export interface PreparedSource {
  readonly pin: string
  readonly root: string
}

const PACKAGES_ROOT = resolve(import.meta.dirname, "../../packages")
const FAMILY_UPSTREAM_NAMES = {
  [FAMILY.AWK]: "onetrue-awk",
  [FAMILY.BASH]: "bash",
  [FAMILY.BINUTILS]: FAMILY.BINUTILS,
  [FAMILY.BTOP]: FAMILY.BTOP,
  [FAMILY.COREUTILS]: "ncurses",
  [FAMILY.DASH]: "dash",
  [FAMILY.DIFFUTILS]: "diffutils",
  [FAMILY.FASTFETCH]: FAMILY.FASTFETCH,
  [FAMILY.FILE]: FAMILY.FILE,
  [FAMILY.FINDUTILS]: FAMILY.FINDUTILS,
  [FAMILY.GIT_WASI]: "git",
  [FAMILY.GREP]: FAMILY.GREP,
  [FAMILY.GZIP]: FAMILY.GZIP,
  [FAMILY.JQ]: "jq",
  [FAMILY.LESS]: FAMILY.LESS,
  [FAMILY.LIBARCHIVE]: FAMILY.LIBARCHIVE,
  [FAMILY.MAKE]: FAMILY.MAKE,
  [FAMILY.PATCH]: FAMILY.PATCH,
  [FAMILY.PYTHON]: "cpython",
  [FAMILY.SED]: FAMILY.SED,
  [FAMILY.SQLITE3]: "sqlite",
  [FAMILY.TAR]: "libarchive",
  [FAMILY.TREE]: FAMILY.TREE,
  [FAMILY.UTIL_LINUX]: FAMILY.UTIL_LINUX,
} as const
export type CompiledFamily = keyof typeof FAMILY_UPSTREAM_NAMES

const FAMILY_DATA: Partial<Record<CompiledFamily, readonly string[]>> = {
  [FAMILY.FILE]: ["magic/Header", "magic/Localstuff", "magic/Magdir"],
}

const TRACKED_FILE = { SOURCES: "compiled-sources.json", NOTICES: "compiled-notices.txt" } as const
/**
 * Carries a family's `recordDirectory` into its build steps. Only `familyUpstream` reads it: the
 * libraries a family links are built in the same process, and are always checked.
 */
export const RECORD_DIRECTORY_ENV = "WAFFLE_RECORD_COMPILED_SOURCES"
const SNAPSHOT = { SOURCE: "source", PIN: "pin" } as const
const GENERATED_BASE = { SOURCE: "<source>", WORKING_DIRECTORY: "<working directory>" } as const

export function isCompiledFamily(family: string): family is CompiledFamily {
  return Object.hasOwn(FAMILY_UPSTREAM_NAMES, family)
}

/** The tracked list, for the recorders to format. The notices are plain text. */
export function compiledSourcesPath({ directory }: CompiledUpstream): string {
  return join(directory, TRACKED_FILE.SOURCES)
}

/** The gate that a family's traced build read only listed files. */
export function compiledSourcesGate(family: CompiledFamily): string {
  return `${family}:compiled-sources`
}

/** The C upstream a program family compiles. */
export function familyUpstream(family: CompiledFamily): CompiledUpstream {
  return {
    name: FAMILY_UPSTREAM_NAMES[family],
    directory: join(PACKAGES_ROOT, family),
    data: FAMILY_DATA[family],
    recordCommand: `bun scripts/record-compiled-sources.ts ${family}`,
    recordDirectory: process.env[RECORD_DIRECTORY_ENV],
  }
}

function assertPaths(value: unknown, label: string): string[] {
  assert.ok(Array.isArray(value), `${label} must be an array`)
  return value.map((path, index) => assertNonEmptyString(path, `${label}[${index}]`))
}

function readSourcesRecord(upstream: CompiledUpstream) {
  const path = compiledSourcesPath(upstream)
  const record = assertPlainObject(parseStrictJson(readFileSync(path, "utf8")), path, [
    "pin",
    "roots",
    "files",
    "inputs",
    "unshippedNotices",
    "generated",
    "licenses",
  ])
  const files = assertPaths(record.files, `${path} files`)
  assert.ok(files.length > 0, `${path} lists no files`)
  const sources: CompiledSources = {
    pin: assertNonEmptyString(record.pin, `${path} pin`),
    files,
    inputs: record.inputs === undefined ? undefined : assertPaths(record.inputs, `${path} inputs`),
    unshippedNotices:
      record.unshippedNotices === undefined
        ? undefined
        : parseUnshippedNotices(record.unshippedNotices, `${path} unshippedNotices`),
    ...(record.generated === undefined
      ? {}
      : { generated: parseGeneratedFiles(record.generated, `${path} generated`) }),
    licenses: parseLicenseFiles(record.licenses, `${path} licenses`),
  }
  return { path, record, sources }
}

export function readCompiledSources(upstream: CompiledUpstream): CompiledSources {
  return readSourcesRecord(upstream).sources
}

/** The list of a C family, with where its traced build may read from. */
export function readTracedSources(upstream: CompiledUpstream): TracedSources {
  const { path, record, sources } = readSourcesRecord(upstream)
  return {
    ...sources,
    roots: assertPaths(record.roots, `${path} roots`),
    generated: parseGeneratedFiles(record.generated, `${path} generated`),
  }
}

/** The tracked notices of an upstream's compiled files, ready to append to a notices file. */
export function compiledSourceNotices({ directory, recordDirectory }: CompiledUpstream): string {
  if (recordDirectory !== undefined) return ""
  return readFileSync(join(directory, TRACKED_FILE.NOTICES), "utf8")
}

function filesAt(root: string, path: string): string[] {
  if (statSync(join(root, path)).isFile()) return [path]
  return Array.from(sourceMembers(join(root, path)), (name) => join(path, name))
}

/** Adds the upstream files that the shipped data is made from to what a build read. */
function withData<T extends BuildFiles>({ data = [] }: CompiledUpstream, root: string, read: T): T {
  return {
    ...read,
    inputs: (read.inputs ?? []).concat(data.flatMap((path) => filesAt(root, path))),
  }
}

function noticesInSource(name: string, root: string, sources: CompiledSources): string {
  const read = { files: sources.files, inputs: buildInputs(sources) }
  const notices = sourceFileNotices(root, read, sources.unshippedNotices)
  const sections = licenseFileSections(name, root, sources.licenses)
  return formatNoticeSections(sections.concat(noticeSections(name, notices)))
}

type BuildFiles = Pick<CompiledSources, "files" | "inputs" | "generated">

/** The upstream files that only reach the package through a generator. */
function buildInputs({ files, inputs = [], generated = NO_GENERATED_FILES }: BuildFiles): string[] {
  const compiled = new Set(files)
  return Array.from(new Set(inputs.concat(generatorInputs(generated))).difference(compiled))
}

/** Every upstream file whose text ends up in the package, directly or through a generator. */
function shippedFiles(sources: BuildFiles): string[] {
  return sources.files.concat(buildInputs(sources)).toSorted()
}

function snapshotSource(recordDirectory: string, source: PreparedSource): void {
  const snapshot = join(recordDirectory, SNAPSHOT.SOURCE)
  rmSync(snapshot, { recursive: true, force: true })
  cpSync(source.root, snapshot, { recursive: true, verbatimSymlinks: true })
  writeFileSync(join(recordDirectory, SNAPSHOT.PIN), source.pin)
}

/**
 * Check the tracked notices against the source a build is about to compile. Every build calls
 * this when it prepares its source, so a source bump fails until its notices are recorded again.
 */
export function verifyCompiledNotices(upstream: CompiledUpstream, source: PreparedSource): void {
  if (upstream.recordDirectory !== undefined) {
    snapshotSource(upstream.recordDirectory, source)
    return
  }
  const sources = withData(upstream, source.root, readCompiledSources(upstream))
  assert.equal(
    sources.pin,
    source.pin,
    `The compiled file list of ${upstream.name} is from another source; run ${upstream.recordCommand}`,
  )
  verifyLicenseFiles(
    upstream.name,
    { root: source.root, files: shippedFiles(sources) },
    sources.licenses,
    upstream.directory,
  )
  assert.ok(
    noticesInSource(upstream.name, source.root, sources) === compiledSourceNotices(upstream),
    `The notices in the compiled files of ${upstream.name} changed; run ${upstream.recordCommand}`,
  )
}

/** Some generators put their process number in a file's name. */
function withoutNumbers(path: string): string {
  return path.replace(/[^/]*$/, (name) => name.replace(/\d+/g, "#"))
}

/** The path of a location inside the source copy that holds it. */
function pathInRoots(roots: readonly string[], location: string): string | undefined {
  const root = roots.find((directory) => location.startsWith(`${directory}/`))
  return root === undefined ? undefined : location.slice(root.length + 1)
}

/** How the list names a file that is not in the upstream source. */
function generatedEntry(roots: readonly string[], location: string): string {
  const path = pathInRoots(roots, location)
  return withoutNumbers(path === undefined ? location : join(GENERATED_BASE.SOURCE, path))
}

/** Sort what a build read into files of the upstream source, `members`, and all others. */
function sortTrace(
  { directories, files, headers }: CompileTrace,
  roots: readonly string[],
  members: ReadonlySet<string>,
): { readonly files: readonly string[]; readonly generated: readonly string[] } {
  const read = new Set<string>()
  const others = new Set<string>()
  const sort = (locations: readonly string[], otherwise: string) => {
    const found = locations
      .map((location) => pathInRoots(roots, location) ?? "")
      .filter((path) => members.has(path))
    for (const path of found) read.add(path)
    if (found.length === 0) others.add(otherwise)
  }
  for (const location of files) sort([location], generatedEntry(roots, location))
  for (const header of headers) {
    const logged = `${GENERATED_BASE.WORKING_DIRECTORY}/${header}`
    sort(
      directories.map((directory) => join(directory, header)),
      withoutNumbers(logged),
    )
  }
  const sourceFiles = Array.from(read)
  sourceFiles.sort()
  const generated = Array.from(others)
  generated.sort()
  return { files: sourceFiles, generated }
}

/** Fail when a build compiled a file that neither the upstream's list nor its build accounts for. */
export function assertCompiledSourcesListed(upstream: CompiledUpstream, trace: CompileTrace): void {
  const { roots, files, generated } = readTracedSources(upstream)
  const read = sortTrace(trace, roots, new Set(files))
  assert.deepEqual(
    read.generated.filter((entry) => !isGeneratedFile(generated, entry)),
    [],
    `${upstream.name} compiles files its list lacks; run ${upstream.recordCommand}`,
  )
}

function sourceMembers(sourceRoot: string): Set<string> {
  const entries = readdirSync(sourceRoot, { recursive: true, withFileTypes: true })
  return new Set(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) => relative(sourceRoot, join(entry.parentPath, entry.name))),
  )
}

/** The directory a location is in when the longest possible end of it is a source path. */
function sourceRootOf(members: ReadonlySet<string>, location: string): string | undefined {
  const names = location.split("/")
  const start = names.findIndex(
    (_, index) => index > 0 && members.has(names.slice(index).join("/")),
  )
  return start < 0 ? undefined : names.slice(0, start).join("/")
}

/** Directories that hold a copy of the source, leaving out any inside another one. */
function sourceRoots(members: ReadonlySet<string>, locations: readonly string[]): string[] {
  const roots = new Set(locations.map((location) => sourceRootOf(members, location)))
  roots.delete(undefined)
  const found = Array.from(roots as ReadonlySet<string>)
  return found.filter((root) => pathInRoots(found, root) === undefined).toSorted()
}

/** What the tracked list says about files nobody can classify from a build alone. */
function readPrevious(
  upstream: CompiledUpstream,
): Pick<TracedSources, "generated" | "licenses" | "unshippedNotices"> {
  const nothing = { generated: NO_GENERATED_FILES, licenses: NO_LICENSE_FILES }
  if (!existsSync(compiledSourcesPath(upstream))) return nothing
  return { ...nothing, ...readCompiledSources(upstream) }
}

/** Rewrite an upstream's list and notices from a traced build and the source it prepared. */
export function recordCompiledSources(
  upstream: CompiledUpstream,
  recordDirectory: string,
  trace: CompileTrace,
): TracedSources {
  const snapshot = join(recordDirectory, SNAPSHOT.SOURCE)
  const members = sourceMembers(snapshot)
  const roots = sourceRoots(members, trace.files)
  const previous = readPrevious(upstream)
  const { files, generated: written } = sortTrace(trace, roots, members)
  const generated = updateGeneratedFiles(previous.generated, written, Array.from(members))
  const licenses = updateLicenseFiles(
    previous.licenses,
    licenseFilesCovering(
      snapshot,
      shippedFiles(withData(upstream, snapshot, { files, generated })),
    ),
  )
  const pin = readFileSync(join(recordDirectory, SNAPSHOT.PIN), "utf8")
  const { unshippedNotices } = previous
  const sources: TracedSources = { pin, roots, files, unshippedNotices, generated, licenses }
  writeSources(upstream, snapshot, sources)
  return sources
}

function writeSources(upstream: CompiledUpstream, root: string, sources: CompiledSources): void {
  writeFileSync(compiledSourcesPath(upstream), `${JSON.stringify(sources, null, 2)}\n`)
  writeFileSync(
    join(upstream.directory, TRACKED_FILE.NOTICES),
    noticesInSource(upstream.name, root, withData(upstream, root, sources)),
  )
}

/**
 * Rewrite the list of an upstream whose build is checked another way, and the notices its files
 * in `root` carry. License files keep what the list said about them, and new ones are included.
 */
export function writeCompiledSources(
  upstream: CompiledUpstream,
  root: string,
  { pin, files, inputs }: Pick<CompiledSources, "pin" | "files" | "inputs">,
): void {
  const { licenses: previous, unshippedNotices } = readPrevious(upstream)
  const licenses = updateLicenseFiles(
    previous,
    licenseFilesCovering(root, shippedFiles({ files, inputs })),
  )
  writeSources(upstream, root, { pin, files, inputs, unshippedNotices, licenses })
}
