import assert from "node:assert/strict"
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, join, normalize, relative, resolve, sep } from "node:path"
import { distinctNoticeSections } from "./compiled-notices.ts"
import { assertNonEmptyString, assertPlainObject, parseStrictJson } from "../json-strict.ts"
import { FAMILY } from "../release-schema.ts"
import { formatNoticeSections } from "./source-notices.ts"

/**
 * Which files of a C upstream a package compiles, and the notices those files carry. Two tracked
 * files hold both: `compiled-sources.json` lists the files a traced build read, and
 * `compiled-notices.txt` has every distinct copyright or license comment in them.
 *
 * Preparing the source fails unless the notices still match it, and building fails when the
 * compiler reads a file the list lacks. `scripts/record-compiled-sources.ts` rewrites both.
 */
export interface CompiledSources {
  /** Archive digest, or source revision, the list was recorded from. */
  readonly pin: string
  /** Paths inside the upstream source. */
  readonly files: readonly string[]
  /**
   * Names of files the build writes before compiling them, with `#` for each number. Static
   * libraries check the content of those files instead, so they list none.
   */
  readonly generated?: readonly string[]
}

export interface CompiledUpstream {
  readonly name: string
  /** Where the two tracked files live. */
  readonly directory: string
}

export interface PreparedSource {
  readonly pin: string
  readonly root: string
}

const PACKAGES_ROOT = resolve(import.meta.dirname, "../../packages")
const FAMILY_UPSTREAM_NAMES = {
  [FAMILY.AWK]: "onetrue-awk",
  [FAMILY.BASH]: "bash",
  [FAMILY.COREUTILS]: "ncurses",
  [FAMILY.DASH]: "dash",
  [FAMILY.DIFFUTILS]: "diffutils",
  [FAMILY.GIT_WASI]: "git",
  [FAMILY.GREP]: "freebsd-grep",
  [FAMILY.JQ]: "jq",
  [FAMILY.PYTHON]: "cpython",
  [FAMILY.TAR]: "libarchive",
} as const
export type CompiledFamily = keyof typeof FAMILY_UPSTREAM_NAMES

const TRACKED_FILE = { SOURCES: "compiled-sources.json", NOTICES: "compiled-notices.txt" } as const
/** When set, preparing a source copies it here for the recorder instead of checking it. */
export const RECORD_DIRECTORY_ENV = "WAFFLE_RECORD_COMPILED_SOURCES"
const SNAPSHOT = { SOURCE: "source", PIN: "pin" } as const
const TRACE_PATH = { COMPILES: "compiles", HEADERS: "headers.log" } as const
const RECORD_COMMAND = "bun scripts/record-compiled-sources.ts"

export function isCompiledFamily(family: string): family is CompiledFamily {
  return Object.hasOwn(FAMILY_UPSTREAM_NAMES, family)
}

/** The gate that a family's traced build read only listed files. */
export function compiledSourcesGate(family: CompiledFamily): string {
  return `${family}:compiled-sources`
}

/** The C upstream a program family compiles. */
export function familyUpstream(family: CompiledFamily): CompiledUpstream {
  return { name: FAMILY_UPSTREAM_NAMES[family], directory: join(PACKAGES_ROOT, family) }
}

function assertPaths(value: unknown, label: string): string[] {
  assert.ok(Array.isArray(value), `${label} must be an array`)
  return value.map((path, index) => assertNonEmptyString(path, `${label}[${index}]`))
}

export function readCompiledSources({ directory }: CompiledUpstream): CompiledSources {
  const path = join(directory, TRACKED_FILE.SOURCES)
  const record = assertPlainObject(parseStrictJson(readFileSync(path, "utf8")), path, [
    "pin",
    "files",
    "generated",
  ])
  const files = assertPaths(record.files, `${path} files`)
  assert.ok(files.length > 0, `${path} lists no files`)
  return {
    pin: assertNonEmptyString(record.pin, `${path} pin`),
    files,
    ...(record.generated === undefined
      ? {}
      : { generated: assertPaths(record.generated, `${path} generated`) }),
  }
}

/** The tracked notices of an upstream's compiled files, ready to append to a notices file. */
export function compiledSourceNotices({ directory }: CompiledUpstream): string {
  if (process.env[RECORD_DIRECTORY_ENV] !== undefined) return ""
  return readFileSync(join(directory, TRACKED_FILE.NOTICES), "utf8")
}

function noticesInSource(name: string, root: string, files: readonly string[]): string {
  return formatNoticeSections(distinctNoticeSections(name, root, files))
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
  const recordDirectory = process.env[RECORD_DIRECTORY_ENV]
  if (recordDirectory !== undefined) {
    snapshotSource(recordDirectory, source)
    return
  }
  const { pin, files } = readCompiledSources(upstream)
  assert.equal(
    pin,
    source.pin,
    `The compiled file list of ${upstream.name} is from another source; run ${RECORD_COMMAND}`,
  )
  assert.ok(
    noticesInSource(upstream.name, source.root, files) === compiledSourceNotices(upstream),
    `The notices in the compiled files of ${upstream.name} changed; run ${RECORD_COMMAND}`,
  )
}

/**
 * Environment that makes every Clang started under it log what it compiles into `directory`.
 *
 * Each compile writes a compilation database fragment to a file of its own, because parallel
 * compilers appending to one log split each other's long lines. Header lines are short single
 * writes, which do not. Links ignore the added flag, and the markers around it keep them quiet.
 */
export function compileTraceEnvironment(directory: string): Record<string, string> {
  const compiles = join(directory, TRACE_PATH.COMPILES)
  assert.ok(!/\s/.test(compiles), `The trace directory has a space: ${compiles}`)
  mkdirSync(compiles)
  const flags = [
    "--start-no-unused-arguments",
    "-gen-cdb-fragment-path",
    compiles,
    "--end-no-unused-arguments",
  ]
  return {
    // `#` keeps Clang from reporting the edit, and `+` appends an argument.
    CCC_OVERRIDE_OPTIONS: ["#"].concat(flags.map((flag) => `+${flag}`)).join(" "),
    CC_PRINT_HEADERS: "1",
    CC_PRINT_HEADERS_FILE: join(directory, TRACE_PATH.HEADERS),
  }
}

function readLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n") : []
}

const STANDARD_INPUT = "-"
// A fragment is nearly JSON: the compiler arguments after these two fields use YAML escapes.
const FRAGMENT = /^\{ "directory": "([^"\\]+)", "file": "([^"\\]+)",/

/** The file a compilation database fragment is about. */
function fragmentFile(path: string): string {
  const [, directory, file] = FRAGMENT.exec(readFileSync(path, "utf8")) ?? []
  assert.ok(directory && file, `${path} is not a compilation database fragment`)
  return file === STANDARD_INPUT ? file : resolve(directory, file)
}

function compiledFiles(directory: string): string[] {
  const fragments = join(directory, TRACE_PATH.COMPILES)
  if (!existsSync(fragments)) return []
  return readdirSync(fragments)
    .map((name) => fragmentFile(join(fragments, name)))
    .filter((file) => file !== STANDARD_INPUT)
}

const CONFIGURE_PROBE = /(^|\/)(conftest|confdefs|CMakeFiles)\b/

/** Every file the traced compilers read, as they named it: absolute, or relative to some directory. */
export function tracedSources(directory: string, externalRoots: readonly string[]): string[] {
  const compiled = compiledFiles(directory)
  assert.ok(compiled.length > 0, "The build did not run the traced compiler")
  const opened = compiled.concat(readLines(join(directory, TRACE_PATH.HEADERS)))
  const paths = new Set(opened.filter((path) => path.length > 0).map((path) => normalize(path)))
  return Array.from(paths).filter(
    (path) =>
      !CONFIGURE_PROBE.test(path) && !externalRoots.some((root) => path.startsWith(root + sep)),
  )
}

/**
 * The entries of `known` a traced path can name. Builds copy sources into scratch directories and
 * compile from inside them, so only the end of the path identifies the file.
 */
function matchingPaths(known: readonly string[], traced: string): string[] {
  const path = traced.replace(/^(\.\.\/)+/, "")
  return known.filter(
    (entry) => entry === path || path.endsWith(`/${entry}`) || entry.endsWith(`/${path}`),
  )
}

/** The name of a file a build writes. Some generators put their process number in it. */
function generatedName(path: string): string {
  return basename(path).replace(/\d+/g, "#")
}

/** Fail when a build compiled a file that neither the upstream's list nor its build accounts for. */
export function assertCompiledSourcesListed(
  upstream: CompiledUpstream,
  traced: readonly string[],
): void {
  const { files, generated = [] } = readCompiledSources(upstream)
  const written = new Set(generated)
  const unlisted = traced.filter(
    (path) => !written.has(generatedName(path)) && matchingPaths(files, path).length === 0,
  )
  assert.deepEqual(
    unlisted,
    [],
    `${upstream.name} compiles files its list lacks; run ${RECORD_COMMAND}`,
  )
}

function sourceMembers(sourceRoot: string): string[] {
  return readdirSync(sourceRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(sourceRoot, join(entry.parentPath, entry.name)))
}

/** Rewrite an upstream's list and the notices its files in `root` carry. */
export function writeCompiledSources(
  upstream: CompiledUpstream,
  root: string,
  sources: CompiledSources,
): void {
  writeFileSync(
    join(upstream.directory, TRACKED_FILE.SOURCES),
    `${JSON.stringify(sources, null, 2)}\n`,
  )
  writeFileSync(
    join(upstream.directory, TRACKED_FILE.NOTICES),
    noticesInSource(upstream.name, root, sources.files),
  )
}

/** Rewrite an upstream's list and notices from a traced build and the source it prepared. */
export function recordCompiledSources(
  upstream: CompiledUpstream,
  recordDirectory: string,
  traced: readonly string[],
): CompiledSources {
  const snapshot = join(recordDirectory, SNAPSHOT.SOURCE)
  const members = sourceMembers(snapshot)
  const matches = new Map(traced.map((path) => [path, matchingPaths(members, path)]))
  const files = Array.from(new Set(Array.from(matches.values()).flat())).toSorted()
  const generated = traced.filter((path) => matches.get(path)?.length === 0)
  const sources = {
    pin: readFileSync(join(recordDirectory, SNAPSHOT.PIN), "utf8"),
    files,
    generated: Array.from(new Set(generated.map(generatedName))).toSorted(),
  }
  writeCompiledSources(upstream, snapshot, sources)
  return sources
}
