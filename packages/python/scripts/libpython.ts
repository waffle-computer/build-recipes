import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  PROGRAM_MAX_MEMORY_BYTES,
  WASI_THREADS_TARGET,
  hasSysrootOutputs,
  runtimeBuildInputs,
  wasiBuildConfiguration,
  wasiCommandPath,
  wasiSysrootCommand,
  type WasiBuildRecipe,
} from "@waffle-os/runtime/tooling"
import { BUILD_DIRECTORY, BUILD_PREFIX } from "../src/stdlib-tar.ts"
import {
  SOURCE_RECEIPT_FILE,
  ensurePreparedPythonSource,
  pythonSource,
  regularFiles,
  sha256,
} from "./python-source.ts"

const packageRoot = resolve(import.meta.dirname, "..")
const repositoryRoot = resolve(packageRoot, "../..")

export const LIBPYTHON_SCHEMA = "waffle-libpython/1"
export const LIBPYTHON_TARGET = WASI_THREADS_TARGET
export const LIBPYTHON_RECEIPT = "libpython-build.json"
export const PYTHON_ABI = "3.15"
export const libpythonStore = resolve(packageRoot, ".build/libpython", LIBPYTHON_TARGET)
const PROVENANCE = "third-party/cpython/provenance.json"
const BUILD_JOBS = 2
const SOURCE_DATE_EPOCH = "1792947471"
/** Ordinary objects, like the other static libraries Blender links: no LTO bitcode, no DWARF. */
const LIBRARY_C_FLAGS = ["-O2", "-g0"] as const
const PRINT_MAKEFILE = "print-variable.mk"
const LINK_VARIABLES = ["MODLIBS", "LIBS", "SYSLIBS"] as const

export interface SourcePatch {
  readonly path: string
  readonly sha256: string
}

export interface LibpythonReceipt {
  readonly schema: typeof LIBPYTHON_SCHEMA
  readonly key: string
  readonly target: typeof LIBPYTHON_TARGET
  readonly cpython: typeof pythonSource
  readonly patches: readonly SourcePatch[]
  readonly sdk: string
  readonly sysrootIdentity: string
  readonly configure: readonly string[]
  /** Prefix-relative archives, then system libraries, in link order. */
  readonly libraries: readonly string[]
  /** The link flags CPython's own threaded interpreter uses: target, shared memory, main stack. */
  readonly ldflags: readonly string[]
  /** Prefix-relative path to SHA-256 for every installed file. */
  readonly files: Readonly<Record<string, string>>
}

/** An installed prefix: `include/python3.15`, `lib/*.a`, and this build's generated sysconfig. */
export interface Libpython {
  readonly prefix: string
  readonly includeDir: string
  /** Absolute archives and system libraries, in link order. */
  readonly libraries: readonly string[]
  readonly receipt: LibpythonReceipt
}

/** Patches the threaded host build applies to the pinned source; the interpreter uses none. */
export function threadedHostPatches(root = packageRoot): readonly SourcePatch[] {
  const provenance: unknown = JSON.parse(readFileSync(resolve(root, PROVENANCE), "utf8"))
  assert.ok(provenance && typeof provenance === "object" && "threadedHostPatches" in provenance)
  const records = provenance.threadedHostPatches
  assert.ok(Array.isArray(records) && records.length > 0, "threadedHostPatches lists patches")
  return records.map((record: unknown) => {
    assert.ok(record && typeof record === "object" && "path" in record && "sha256" in record)
    const { path, sha256: digest } = record
    assert.ok(typeof path === "string" && typeof digest === "string", "Invalid patch record")
    assert.equal(sha256(readFileSync(resolve(root, path))), digest, `Patch digest: ${path}`)
    return { path, sha256: digest }
  })
}

function libpythonRecipe(): WasiBuildRecipe {
  return { root: repositoryRoot, waffle: runtimeBuildInputs().root, target: LIBPYTHON_TARGET }
}

export function libpythonToolchain() {
  return wasiBuildConfiguration(libpythonRecipe(), { profile: true, sockets: true })
}

/** Hashes the pinned source, its patches, this driver, the SDK version and the sysroot recipe. */
export function libpythonKey(config = libpythonToolchain()): string {
  const hash = createHash("sha256")
  hash.update(`${LIBPYTHON_SCHEMA}\n${LIBPYTHON_TARGET}\n${pythonSource.archiveSha256}\n`)
  hash.update(readFileSync(resolve(packageRoot, PROVENANCE)))
  for (const patch of threadedHostPatches()) hash.update(`${patch.path}\0${patch.sha256}\n`)
  hash.update(readFileSync(import.meta.filename))
  hash.update(readFileSync(resolve(config.sdk, "VERSION")))
  hash.update(config.identity)
  return hash.digest("hex")
}

const LOGICAL_PATHS = {
  node: "<node>",
  wasiCommand: "<wasi-command>",
  sysroot: "<sysroot>",
} as const

/** The tooling command runner's contract for imported-memory guests: one non-root grant. */
function hostRunnerTemplate(node: string): string {
  return `${node} --disable-warning=ExperimentalWarning ${wasiCommandPath()} --dir /checkout={CHECKOUT} --`
}

function configureArguments(hostRunner: string): readonly string[] {
  return [
    "configure-host",
    "--host-runner",
    hostRunner,
    "--",
    "--config-cache",
    "--enable-wasm-pthreads",
    "--enable-ipv6",
    // Same as the interpreter: WASI's struct rusage lacks the BSD fields posixmodule.c reads.
    "ac_cv_func_wait3=no",
    "ac_cv_func_wait4=no",
  ]
}

function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
  execFileSync(command, Array.from(args), { cwd, env, stdio: "inherit" })
}

function makeWords(hostDir: string, printer: string, name: string): string[] {
  const value = execFileSync(
    "make",
    ["--no-print-directory", "-s", "-f", "Makefile", "-f", printer, `print-${name}`],
    { cwd: hostDir, encoding: "utf8" },
  )
  return value.split(/\s+/).filter(Boolean)
}

/**
 * libpython3.15.a, then the HACL* and expat archives its built-in modules need (CPython's
 * `libainstall` installs none of them), then the system libraries, as CPython links itself.
 */
function installPrefix(hostDir: string, prefix: string, printer: string) {
  run("make", ["inclinstall", `prefix=${prefix}`], hostDir, process.env)
  const words = LINK_VARIABLES.flatMap((name) => makeWords(hostDir, printer, name))
  const archives = makeWords(hostDir, printer, "LIBRARY").concat(
    words.filter((word) => word.endsWith(".a")),
  )
  const sysconfig = resolve(prefix, "lib", `python${PYTHON_ABI}`)
  mkdirSync(sysconfig, { recursive: true })
  const libraries = archives.map((archive) => {
    const installed = `lib/${basename(archive)}`
    cpSync(resolve(hostDir, archive), resolve(prefix, installed), { errorOnExist: true })
    return installed
  })
  const generated = resolve(hostDir, BUILD_DIRECTORY)
  for (const name of regularFiles(generated).filter((file) => !file.includes("__pycache__/"))) {
    cpSync(resolve(generated, name), resolve(sysconfig, name), { errorOnExist: true })
  }
  const system = new Set(words.filter((word) => word.startsWith("-l")))
  const ldflags = makeWords(hostDir, printer, "PY_LDFLAGS_NODIST")
  return { libraries: libraries.concat(Array.from(system)), ldflags }
}

async function compile(work: string, output: string, key: string): Promise<LibpythonReceipt> {
  const recipe = libpythonRecipe()
  const [sysrootCommand, sysrootArgs] = wasiSysrootCommand(recipe)
  run(sysrootCommand, sysrootArgs, recipe.root, process.env)
  const config = libpythonToolchain()
  assert.ok(hasSysrootOutputs(config.sysroot, LIBPYTHON_TARGET), "Incomplete threads sysroot")
  const source = resolve(work, "source")
  cpSync(await ensurePreparedPythonSource(packageRoot), source, {
    recursive: true,
    errorOnExist: true,
  })
  rmSync(resolve(source, SOURCE_RECEIPT_FILE))
  const patches = threadedHostPatches()
  for (const patch of patches) {
    const file = resolve(packageRoot, patch.path)
    run("patch", ["-p1", "-s", "--no-backup-if-mismatch", "-i", file], source, process.env)
  }
  const tmp = resolve(work, "tmp")
  mkdirSync(tmp)
  const nativeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    WASI_SDK_PATH: config.sdk,
    SOURCE_DATE_EPOCH,
    TMPDIR: tmp,
  }
  delete nativeEnv.CFLAGS
  delete nativeEnv.CPPFLAGS
  delete nativeEnv.LDFLAGS
  const target = `--target=${LIBPYTHON_TARGET} --sysroot=${config.sysroot}`
  const hostEnv: NodeJS.ProcessEnv = {
    ...nativeEnv,
    CFLAGS: [target].concat(LIBRARY_C_FLAGS, config.cFlags).join(" "),
    CPPFLAGS: target,
    LDFLAGS: [target, `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`]
      .concat(config.cLinkFlags)
      .join(" "),
  }
  const node = execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim()
  const configure = configureArguments(hostRunnerTemplate(node))
  const driver = ["-X", `cpu_count=${BUILD_JOBS}`, "Platforms/WASI"]
  run("python3", driver.concat("configure-build-python", "--", "--config-cache"), source, nativeEnv)
  run("python3", driver.concat("make-build-python"), source, nativeEnv)
  run("python3", driver.concat(configure), source, hostEnv)
  // `make-host` also runs `python.sh --version`, which needs a host runner for threaded guests.
  const hostDir = resolve(source, BUILD_PREFIX)
  run("make", [`--jobs=${BUILD_JOBS}`, "all"], hostDir, nativeEnv)
  const printer = resolve(work, PRINT_MAKEFILE)
  writeFileSync(printer, "print-%:\n\t@echo $($*)\n")
  const prefix = resolve(output, "prefix")
  const installed = installPrefix(hostDir, prefix, printer)
  return {
    schema: LIBPYTHON_SCHEMA,
    key,
    target: LIBPYTHON_TARGET,
    cpython: pythonSource,
    patches,
    sdk: readFileSync(resolve(config.sdk, "VERSION"), "utf8").trim(),
    sysrootIdentity: config.identity,
    configure: configure.map((arg) =>
      arg
        .replaceAll(config.sysroot, LOGICAL_PATHS.sysroot)
        .replaceAll(wasiCommandPath(), LOGICAL_PATHS.wasiCommand)
        .replaceAll(node, LOGICAL_PATHS.node),
    ),
    ...installed,
    files: Object.fromEntries(
      regularFiles(prefix).map((name) => [name, sha256(readFileSync(resolve(prefix, name)))]),
    ),
  }
}

function entryFor(key: string): string {
  return resolve(libpythonStore, key)
}

/** Reads a built entry and re-hashes every installed file against its receipt. */
export function readLibpython(key = libpythonKey()): Libpython {
  const entry = entryFor(key)
  const receiptPath = resolve(entry, LIBPYTHON_RECEIPT)
  assert.ok(existsSync(receiptPath), `No threaded libpython for ${key}; run build:libpython`)
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as LibpythonReceipt
  assert.equal(receipt.schema, LIBPYTHON_SCHEMA)
  assert.equal(receipt.key, key)
  const prefix = resolve(entry, "prefix")
  const files = regularFiles(prefix)
  assert.deepEqual(files, Object.keys(receipt.files).toSorted(), "Installed libpython file set")
  for (const name of files) {
    assert.equal(sha256(readFileSync(resolve(prefix, name))), receipt.files[name], name)
  }
  return {
    prefix,
    includeDir: resolve(prefix, "include", `python${PYTHON_ABI}`),
    libraries: receipt.libraries.map((item) =>
      item.startsWith("-l") ? item : resolve(prefix, item),
    ),
    receipt,
  }
}

/** Builds the threaded libpython for the current inputs unless the store already holds it. */
export async function ensureLibpython(): Promise<Libpython> {
  const key = libpythonKey()
  const entry = entryFor(key)
  if (existsSync(entry)) return readLibpython(key)
  mkdirSync(libpythonStore, { recursive: true })
  const staging = mkdtempSync(resolve(libpythonStore, `.${key.slice(0, 12)}-`))
  try {
    const output = resolve(staging, "entry")
    mkdirSync(output)
    const receipt = await compile(resolve(staging, "work"), output, key)
    writeFileSync(resolve(output, LIBPYTHON_RECEIPT), `${JSON.stringify(receipt, null, 2)}\n`)
    renameSync(output, entry)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return readLibpython(key)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const option = process.argv[2]
  if (option === "--key") {
    console.log(libpythonKey())
  } else {
    assert.equal(option, undefined, `Unknown option: ${option}`)
    const { prefix, receipt } = await ensureLibpython()
    console.log(JSON.stringify({ prefix, key: receipt.key, libraries: receipt.libraries }))
  }
}
