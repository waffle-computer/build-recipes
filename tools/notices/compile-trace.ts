import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, resolve, sep } from "node:path";

const TRACE_PATH = { COMPILES: "compiles", HEADERS: "headers.log" } as const;
const REPOSITORY = resolve(import.meta.dirname, "../..");
/** How a location names the directories that differ between machines. */
const LOCATION_BASE = { REPOSITORY: "<repository>", SCRATCH: "<scratch>" } as const;

/** What the compilers of one build read. Paths are locations, see `traceLocation`. */
export interface CompileTrace {
  /** Directories the compilers ran in. */
  readonly directories: readonly string[];
  /** Files a compiler named by an absolute path. */
  readonly files: readonly string[];
  /** Headers named relative to one of `directories`. Clang does not log which. */
  readonly headers: readonly string[];
}

/**
 * Environment that makes every Clang started under it log what it compiles into `directory`.
 *
 * Each compile writes a compilation database fragment to a file of its own, because parallel
 * compilers appending to one log split each other's long lines. Header lines are short single
 * writes, which do not. Links ignore the added flag, and the markers around it keep them quiet.
 */
export function compileTraceEnvironment(directory: string): Record<string, string> {
  const compiles = join(directory, TRACE_PATH.COMPILES);
  assert.ok(!/\s/.test(compiles), `The trace directory has a space: ${compiles}`);
  mkdirSync(compiles);
  const flags = [
    "--start-no-unused-arguments",
    "-gen-cdb-fragment-path",
    compiles,
    "--end-no-unused-arguments",
  ];
  return {
    // `#` keeps Clang from reporting the edit, and `+` appends an argument.
    CCC_OVERRIDE_OPTIONS: ["#"].concat(flags.map((flag) => `+${flag}`)).join(" "),
    CC_PRINT_HEADERS: "1",
    CC_PRINT_HEADERS_FILE: join(directory, TRACE_PATH.HEADERS),
  };
}

/** Directories builds make their scratch directories in. */
function scratchParents(): string[] {
  const parents = [process.env.RUNNER_TEMP, tmpdir()].filter((path) => path !== undefined);
  const existing = parents.filter((path) => existsSync(path));
  return Array.from(new Set(existing.flatMap((path) => [resolve(path), realpathSync(path)])));
}

/** Replace what each run picks anew in a path: the first `mkdtemp` suffix, and digests. */
function withoutRunNames(path: string): string {
  return path.replace(/-[A-Za-z0-9]{6}(?=\/)/, "-*").replace(/[0-9a-f]{16,}/g, "*");
}

/**
 * Name a file the same way on every machine and in every run: `<repository>/…` or `<scratch>/…`,
 * with `*` for names picked at random. A path in neither directory stays as it is.
 */
export function traceLocation(path: string): string {
  const bases = scratchParents()
    .map((base): [string, string] => [base, LOCATION_BASE.SCRATCH])
    .concat([[REPOSITORY, LOCATION_BASE.REPOSITORY]])
    .toSorted(([a], [b]) => b.length - a.length);
  const [base, name] = bases.find(([directory]) => path.startsWith(directory + sep)) ?? [];
  if (base === undefined) return path;
  return name + withoutRunNames(path.slice(base.length));
}

const STANDARD_INPUTS: ReadonlySet<string> = new Set(["-", "/dev/null"]);
// A fragment is nearly JSON: the compiler arguments after these two fields use YAML escapes.
const FRAGMENT = /^\{ "directory": "([^"\\]+)", "file": "([^"\\]+)",/;
/** What Autoconf's `configure` and `config.guess`, and CMake, compile to examine the compiler. */
const CONFIGURE_PROBE =
  /(^|\/)conf(test|tst\d*|defs)\.[^/]+$|\/cg[A-Za-z0-9]{6}\/dummy\.c$|\/CMakeFiles\/|\/share\/cmake-\d[^/]*\/Modules\//;

interface Compile {
  readonly directory: string;
  readonly file: string;
}

function readCompile(path: string): Compile {
  const [, directory, file] = FRAGMENT.exec(readFileSync(path, "utf8")) ?? [];
  assert.ok(directory && file, `${path} is not a compilation database fragment`);
  return { directory, file: STANDARD_INPUTS.has(file) ? file : resolve(directory, file) };
}

function readCompiles(directory: string): Compile[] {
  const fragments = join(directory, TRACE_PATH.COMPILES);
  if (!existsSync(fragments)) return [];
  return readdirSync(fragments)
    .map((name) => readCompile(join(fragments, name)))
    .filter(({ file }) => !STANDARD_INPUTS.has(file) && !CONFIGURE_PROBE.test(file));
}

function readHeaders(directory: string): string[] {
  const log = join(directory, TRACE_PATH.HEADERS);
  if (!existsSync(log)) return [];
  const lines = readFileSync(log, "utf8").split("\n");
  return lines.filter((path) => path.length > 0).map((path) => normalize(path));
}

function distinct(values: readonly string[]): string[] {
  const unique = Array.from(new Set(values));
  unique.sort();
  return unique;
}

/** Read what the traced compilers logged, without the headers under `externalRoots`. */
export function readCompileTrace(
  directory: string,
  externalRoots: readonly string[],
): CompileTrace {
  const compiles = readCompiles(directory);
  assert.ok(compiles.length > 0, "The build did not run the traced compiler");
  const opened = readHeaders(directory);
  assert.ok(opened.length > 0, "The traced compiler did not log the headers it opened");
  const headers = opened.filter((path) => !CONFIGURE_PROBE.test(path));
  const files = compiles
    .map(({ file }) => file)
    .concat(headers.filter((path) => isAbsolute(path)))
    .filter((path) => !externalRoots.some((root) => path.startsWith(root + sep)));
  return {
    directories: distinct(compiles.map((compile) => traceLocation(compile.directory))),
    files: distinct(files.map(traceLocation)),
    headers: distinct(headers.filter((path) => !isAbsolute(path))),
  };
}
