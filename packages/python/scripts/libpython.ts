import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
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
import {
  effectiveBuildEnv,
  hashTrackedInputs,
  measureHostTool,
  measureNodeToolchain,
  measureWasiSdk,
  type HostToolFingerprint,
  type NodeToolchainFingerprint,
  type TrackedFileDigest,
  type WasiSdkFingerprint,
} from "../../../tools/staged-cache/primitives.ts"
import { readStaticLibraryLock } from "../../../tools/static-libraries.ts"
import { BUILD_DIRECTORY, BUILD_PREFIX } from "../src/stdlib-tar.ts"
import { configSiteArgument, waffleConfigSite } from "./configure-site.ts"
import {
  SOURCE_RECEIPT_FILE,
  verifiedPythonSource,
  pythonSource,
  generatedPythonFiles,
  regularFiles,
  sha256,
} from "./python-source.ts"
import {
  ensurePythonLibraries,
  mapPythonLibraries,
  pythonLibraryConfigureEnv,
  pythonLibraryPrefixes,
  type PythonLibrary,
  type PythonLibraryPrefixes,
} from "./static-libraries.ts"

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
  /** Version of every packages/static-libs library whose archive the prefix holds. */
  readonly staticLibraries: Readonly<Record<PythonLibrary, string>>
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

function libpythonRecipe(env: NodeJS.ProcessEnv): WasiBuildRecipe {
  return { root: repositoryRoot, waffle: runtimeBuildInputs().root, env, target: LIBPYTHON_TARGET }
}

export function libpythonToolchain(env: NodeJS.ProcessEnv = process.env) {
  return wasiBuildConfiguration(libpythonRecipe(env), {
    profile: true,
    sockets: true,
    locks: true,
  })
}

/** The resolved configuration fields the threaded host build reads. */
export type LibpythonToolchain = Pick<
  ReturnType<typeof libpythonToolchain>,
  "sdk" | "sysroot" | "identity" | "cFlags" | "cLinkFlags"
>

export interface LibpythonPlanInputs {
  readonly config: LibpythonToolchain
  /** Absolute path of the Node binary the host runner starts. */
  readonly node: string
  readonly wasiCommand: string
  /** Install prefixes of the linked static libraries; a store path names its exact-input key. */
  readonly libraries: PythonLibraryPrefixes
  readonly maxMemoryBytes: number
  /** Host build directory and its generated `build/lib.*` directory, relative to the source. */
  readonly buildPrefix: string
  readonly buildDirectory: string
}

/** Everything `compile` passes to CPython's build; the key hashes this same object. */
export interface LibpythonPlan {
  readonly target: typeof LIBPYTHON_TARGET
  readonly jobs: number
  readonly buildPrefix: string
  readonly buildDirectory: string
  /** Variables set for the native build Python and the host `make`; CFLAGS and friends are unset. */
  readonly nativeEnv: Readonly<Record<string, string>>
  /** Compiler variables for the host `configure`. */
  readonly hostEnv: Readonly<Record<string, string>>
  readonly configure: readonly string[]
}

export function defaultLibpythonPlanInputs(
  config: LibpythonToolchain = libpythonToolchain(),
  env: NodeJS.ProcessEnv = process.env,
): LibpythonPlanInputs {
  return {
    config,
    libraries: pythonLibraryPrefixes(LIBPYTHON_TARGET, env),
    node: execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim(),
    wasiCommand: wasiCommandPath(),
    maxMemoryBytes: PROGRAM_MAX_MEMORY_BYTES,
    buildPrefix: BUILD_PREFIX,
    buildDirectory: BUILD_DIRECTORY,
  }
}

/** The tooling command runner's contract for imported-memory guests: one non-root grant. */
function hostRunnerTemplate(node: string, wasiCommand: string): string {
  return `${node} --disable-warning=ExperimentalWarning ${wasiCommand} --dir /checkout={CHECKOUT} --`
}

export function libpythonPlan(inputs: LibpythonPlanInputs): LibpythonPlan {
  const { config } = inputs
  const target = `--target=${LIBPYTHON_TARGET} --sysroot=${config.sysroot}`
  return {
    target: LIBPYTHON_TARGET,
    jobs: BUILD_JOBS,
    buildPrefix: inputs.buildPrefix,
    buildDirectory: inputs.buildDirectory,
    nativeEnv: { WASI_SDK_PATH: config.sdk, SOURCE_DATE_EPOCH },
    hostEnv: {
      CFLAGS: [target].concat(LIBRARY_C_FLAGS, config.cFlags).join(" "),
      CPPFLAGS: target,
      LDFLAGS: [target, `-Wl,--max-memory=${inputs.maxMemoryBytes}`]
        .concat(config.cLinkFlags)
        .join(" "),
      ...pythonLibraryConfigureEnv(inputs.libraries),
    },
    configure: [
      "configure-host",
      "--host-runner",
      hostRunnerTemplate(inputs.node, inputs.wasiCommand),
      "--",
      "--config-cache",
      "--enable-wasm-pthreads",
      "--enable-ipv6",
      // Omit CPython's internal C test extension modules, matching the interpreter build.
      "--disable-test-modules",
      configSiteArgument,
      // Same as the interpreter: WASI's struct rusage lacks the BSD fields posixmodule.c reads.
      "ac_cv_func_wait3=no",
      "ac_cv_func_wait4=no",
      // forkpty() needs fork(), which this build does not have. configure only tries to link it, and
      // falls back to libutil and libbsd.
      "ac_cv_func_forkpty=no",
      "ac_cv_lib_util_forkpty=no",
      "ac_cv_lib_bsd_forkpty=no",
    ],
  }
}

/** Host programs the build runs besides the WASI SDK: the build Python's C compiler and drivers. */
const HOST_TOOLS = ["cc", "make", "patch", "python3"] as const
const VERSION_ARGUMENT = "--version"

/** Repository inputs the build reads: this driver, its imports, the pins, and the patches. */
export const LIBPYTHON_INPUT_PATHS: readonly string[] = [
  "bun.lock",
  "package.json",
  "waffle-sdk.lock.json",
  "tools",
  "packages/python/package.json",
  "packages/python/patches",
  "packages/python/scripts",
  "packages/python/src",
  "packages/python/third-party",
]

/** Everything the key covers. `libpythonKey` is a pure hash of this document. */
export interface LibpythonKeyInputs {
  readonly schema: typeof LIBPYTHON_SCHEMA
  readonly cpython: typeof pythonSource
  readonly patches: readonly SourcePatch[]
  readonly plan: LibpythonPlan
  readonly sysrootIdentity: string
  readonly toolchains: {
    readonly wasiSdk: WasiSdkFingerprint
    readonly node: NodeToolchainFingerprint
    readonly host: readonly HostToolFingerprint[]
  }
  readonly env: Readonly<Record<string, string>>
  readonly files: readonly TrackedFileDigest[]
}

/** Measures the inputs from the same resolved configuration and plan `compile` uses. */
export function measureLibpythonKeyInputs(
  env: NodeJS.ProcessEnv = process.env,
  planInputs: LibpythonPlanInputs = defaultLibpythonPlanInputs(libpythonToolchain(env), env),
): LibpythonKeyInputs {
  const { config } = planInputs
  return {
    schema: LIBPYTHON_SCHEMA,
    cpython: pythonSource,
    patches: threadedHostPatches(),
    plan: libpythonPlan(planInputs),
    sysrootIdentity: config.identity,
    toolchains: {
      wasiSdk: measureWasiSdk(repositoryRoot, env, [LIBPYTHON_TARGET]),
      node: measureNodeToolchain(repositoryRoot, env),
      host: HOST_TOOLS.map((tool) =>
        measureHostTool(tool, [VERSION_ARGUMENT], repositoryRoot, env),
      ),
    },
    env: effectiveBuildEnv(env),
    files: hashTrackedInputs(repositoryRoot, LIBPYTHON_INPUT_PATHS, LIBPYTHON_TARGET),
  }
}

export function libpythonKey(inputs: LibpythonKeyInputs = measureLibpythonKeyInputs()): string {
  return sha256(JSON.stringify(inputs))
}

const LOGICAL_PATHS = {
  node: "<node>",
  wasiCommand: "<wasi-command>",
  sysroot: "<sysroot>",
  configSite: "<config.site-waffle>",
} as const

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
 * libpython3.15.a, then the HACL*, expat and static library archives its built-in modules
 * need (CPython's `libainstall` installs none of them), then the system libraries, as CPython links itself.
 */
function installPrefix(hostDir: string, prefix: string, printer: string, buildDirectory: string) {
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
  const generated = resolve(hostDir, buildDirectory)
  for (const name of generatedPythonFiles(generated)) {
    cpSync(resolve(generated, name), resolve(sysconfig, name), { errorOnExist: true })
  }
  const system = new Set(words.filter((word) => word.startsWith("-l")))
  const ldflags = makeWords(hostDir, printer, "PY_LDFLAGS_NODIST")
  return { libraries: libraries.concat(Array.from(system)), ldflags }
}

function prepareSysroot(env: NodeJS.ProcessEnv) {
  const recipe = libpythonRecipe(env)
  const [sysrootCommand, sysrootArgs] = wasiSysrootCommand(recipe)
  run(sysrootCommand, sysrootArgs, recipe.root, env)
}

async function compile(
  work: string,
  output: string,
  key: string,
  inputs: LibpythonPlanInputs,
  env: NodeJS.ProcessEnv,
): Promise<LibpythonReceipt> {
  const { config } = inputs
  assert.ok(hasSysrootOutputs(config.sysroot, LIBPYTHON_TARGET), "Incomplete threads sysroot")
  const plan = libpythonPlan(inputs)
  const pins = readStaticLibraryLock(repositoryRoot)
  const source = resolve(work, "source")
  cpSync(await verifiedPythonSource(packageRoot), source, {
    recursive: true,
    errorOnExist: true,
  })
  rmSync(resolve(source, SOURCE_RECEIPT_FILE))
  const patches = threadedHostPatches()
  for (const patch of patches) {
    const file = resolve(packageRoot, patch.path)
    run("patch", ["-p1", "-s", "--no-backup-if-mismatch", "-i", file], source, env)
  }
  const tmp = resolve(work, "tmp")
  mkdirSync(tmp)
  const nativeEnv: NodeJS.ProcessEnv = { ...env, ...plan.nativeEnv, TMPDIR: tmp }
  for (const name of Object.keys(plan.hostEnv)) delete nativeEnv[name]
  const hostEnv: NodeJS.ProcessEnv = { ...nativeEnv, ...plan.hostEnv }
  const driver = ["-X", `cpu_count=${plan.jobs}`, "Platforms/WASI"]
  run("python3", driver.concat("configure-build-python", "--", "--config-cache"), source, nativeEnv)
  run("python3", driver.concat("make-build-python"), source, nativeEnv)
  run("python3", driver.concat(plan.configure), source, hostEnv)
  // `make-host` also runs `python.sh --version`, which needs a host runner for threaded guests.
  const hostDir = resolve(source, plan.buildPrefix)
  run("make", [`--jobs=${plan.jobs}`, "all"], hostDir, nativeEnv)
  const printer = resolve(work, PRINT_MAKEFILE)
  writeFileSync(printer, "print-%:\n\t@echo $($*)\n")
  const prefix = resolve(output, "prefix")
  const installed = installPrefix(hostDir, prefix, printer, plan.buildDirectory)
  return {
    schema: LIBPYTHON_SCHEMA,
    key,
    target: LIBPYTHON_TARGET,
    cpython: pythonSource,
    patches,
    staticLibraries: mapPythonLibraries((library) => pins[library].version),
    sdk: readFileSync(resolve(config.sdk, "VERSION"), "utf8").trim(),
    sysrootIdentity: config.identity,
    configure: plan.configure.map((arg) =>
      arg
        .replaceAll(config.sysroot, LOGICAL_PATHS.sysroot)
        .replaceAll(inputs.wasiCommand, LOGICAL_PATHS.wasiCommand)
        .replaceAll(inputs.node, LOGICAL_PATHS.node)
        .replaceAll(waffleConfigSite, LOGICAL_PATHS.configSite),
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
export async function ensureLibpython(env: NodeJS.ProcessEnv = process.env): Promise<Libpython> {
  const planInputs = defaultLibpythonPlanInputs(libpythonToolchain(env), env)
  const key = libpythonKey(measureLibpythonKeyInputs(env, planInputs))
  const entry = entryFor(key)
  if (existsSync(entry)) return readLibpython(key)
  mkdirSync(libpythonStore, { recursive: true })
  const staging = mkdtempSync(resolve(libpythonStore, `.${key.slice(0, 12)}-`))
  try {
    const output = resolve(staging, "entry")
    mkdirSync(output)
    prepareSysroot(env)
    await ensurePythonLibraries(LIBPYTHON_TARGET, env)
    const receipt = await compile(resolve(staging, "work"), output, key, planInputs, env)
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
