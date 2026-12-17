import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  runtimeBuildInputs,
  WASI_THREADS_TARGET,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import { verifyCompiledNotices } from "../../../tools/notices/compiled-sources.ts"
import {
  staticLibraryCacheKeys,
  staticLibraryHost,
  type StaticLibraryHost,
} from "../../../tools/staged-cache/static-library-key.ts"
import {
  NATIVE_TARGET,
  readStaticLibraryLock,
  staticLibraryClosure,
  staticLibraryUpstream,
  type StaticLibrary,
  type StaticLibraryLock,
  type StaticLibraryTarget,
} from "../../../tools/static-libraries.ts"
import {
  CONSUMER_DIRECTORY,
  CONSUMER_PROGRAM,
  guestTestDirectory,
  type RecipeContext,
  type StaticLibraryRecipe,
  type WasiEmulation,
} from "./recipe.ts"
import {
  assertLibrarySourcesRecorded,
  librarySources,
  type LibrarySources,
} from "./library-sources.ts"
import { prepareSource, repoRoot, staticLibsPackageRoot } from "./sources.ts"
import {
  publishDirectory,
  STORE_LAYOUT,
  storeEntryPath,
  verifyStoreEntry,
  writeStoreReceipt,
} from "./store.ts"
import { admittedTestMemory, type TestProgramMemory } from "./test-memory.ts"

const RELEASE_FLAGS = "-O2 -DNDEBUG"
const COMMAND_TIMEOUT_SECONDS = 1800
const SOURCE_PREFIX = "/usr/src"
const STORE_PREFIX = "/usr/lib/waffle-static"
const CMAKE_POLICY_VERSION_MINIMUM = "3.5"
const WASM_EXECUTABLE_SUFFIX = ".wasm"
/**
 * Installed programs, manuals and documents are not link inputs: upstream CLIs are kept as test
 * programs instead, and license texts ship from the lock.
 */
const NON_LINK_INSTALL_DIRS: readonly string[] = ["bin", "share/doc", "share/man"]

export interface InstalledStaticLibrary {
  readonly library: StaticLibrary
  readonly target: StaticLibraryTarget
  readonly key: string
  readonly entry: string
  readonly prefix: string
  readonly includeDir: string
  readonly libDir: string
  readonly testsDir: string
  /** wasi-libc emulation archives a program linking this library must also link. */
  readonly wasiEmulations: readonly WasiEmulation[]
}

/** Receives what each WASI build read, in place of checking it against the tracked list. */
export type RecordSources = (
  library: StaticLibrary,
  sourceDir: string,
  sources: LibrarySources,
) => void

export interface EnsureOptions {
  readonly storeRoot?: string
  readonly env?: NodeJS.ProcessEnv
  readonly recordSources?: RecordSources
}

export function defaultStoreRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.WAFFLE_STATIC_LIBS_STORE ?? resolve(staticLibsPackageRoot, ".build/store"))
}

function scratchBase(env: NodeJS.ProcessEnv): string {
  return env.RUNNER_TEMP ?? env.TMPDIR ?? tmpdir()
}

export async function loadRecipe(library: StaticLibrary): Promise<StaticLibraryRecipe> {
  const url = pathToFileURL(resolve(staticLibsPackageRoot, "libraries", library, "recipe.ts"))
  const module = (await import(url.href)) as { readonly default: StaticLibraryRecipe }
  return module.default
}

function describe(
  library: StaticLibrary,
  target: StaticLibraryTarget,
  key: string,
  entry: string,
  wasiEmulations: readonly WasiEmulation[],
): InstalledStaticLibrary {
  const prefix = join(entry, STORE_LAYOUT.PREFIX)
  return {
    library,
    target,
    key,
    entry,
    prefix,
    includeDir: join(prefix, "include"),
    libDir: join(prefix, "lib"),
    testsDir: join(entry, STORE_LAYOUT.TESTS),
    wasiEmulations,
  }
}

function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): void {
  execFileSync(
    "timeout",
    ["--kill-after=5s", `${COMMAND_TIMEOUT_SECONDS}s`, command].concat(args),
    { cwd, env, stdio: ["ignore", "inherit", "inherit"] },
  )
}

interface Toolchain {
  readonly cmakeArgs: readonly string[]
  readonly wasm?: {
    readonly sysroot: string
    readonly sdk: string
    /** What the build's test programs link with. */
    readonly testMemory: TestProgramMemory
  }
}

/**
 * Provision the pinned sysroots with the caller's environment (release downloads may need a
 * token), then resolve the toolchain from the scrubbed build environment the key measured.
 */
function wasmToolchain(
  target: WasiTarget,
  env: NodeJS.ProcessEnv,
  host: StaticLibraryHost,
  requestedTestMemory: TestProgramMemory | undefined,
): Toolchain {
  const testMemory = admittedTestMemory(requestedTestMemory, target)
  const recipe = { root: repoRoot, waffle: runtimeBuildInputs().root, target, cpp: true }
  const [command, args] = wasiSysrootCommand({ ...recipe, env })
  execFileSync(command, args, { cwd: repoRoot, env, stdio: "inherit" })
  const config = wasiBuildConfiguration({ ...recipe, env: host.env })
  return {
    cmakeArgs: [
      `-DCMAKE_MAKE_PROGRAM=${host.tools.ninja}`,
      `-DWAFFLE_SDK_PATH=${config.sdk}`,
      `-DWAFFLE_SYSROOT=${config.sysroot}`,
      `-DWAFFLE_TARGET=${target}`,
      `-DWAFFLE_MAX_MEMORY=${testMemory.maxBytes}`,
    ],
    wasm: { sysroot: config.sysroot, sdk: config.sdk, testMemory },
  }
}

/** Native builds name the measured host compilers instead of letting CMake search PATH. */
function nativeToolchain(host: StaticLibraryHost): Toolchain {
  const { cc, "c++": cxx } = host.tools
  assert.ok(cc && cxx, "native static-library builds need resolved C and C++ compilers")
  return {
    cmakeArgs: [
      `-DCMAKE_MAKE_PROGRAM=${host.tools.ninja}`,
      `-DCMAKE_C_COMPILER=${cc}`,
      `-DCMAKE_CXX_COMPILER=${cxx}`,
    ],
  }
}

function emulationDefine(emulation: WasiEmulation): string {
  return `_WASI_EMULATED_${emulation.toUpperCase().replaceAll("-", "_")}`
}

/** Link flag a consumer adds for each emulation a linked static library declares. */
export function emulationLibrary(emulation: WasiEmulation): string {
  return `-lwasi-emulated-${emulation}`
}

/**
 * C stack every upstream test program links with. wasm-ld reserves 64 KiB unless told otherwise,
 * while upstream tests assume a native multi-MiB stack (libtiff's write_test_tiff keeps a 406 KiB
 * frame). It reaches executables only: archives carry no stack size, consumers pick their own.
 */
export const TEST_EXECUTABLE_STACK_BYTES = 1_048_576

function cmakeList(values: readonly string[]): string {
  return values.map((value) => `"${value}"`).join(" ")
}

/**
 * Per-build toolchain overlay: the shared Waffle toolchain (Wasm only), dependency prefixes as
 * extra find roots, the test-program stack and initial memory, and path maps so archives carry no
 * build-machine paths.
 */
function writeToolchainOverlay(options: {
  readonly path: string
  readonly target: StaticLibraryTarget
  readonly library: StaticLibrary
  readonly sourceDir: string
  readonly buildDir: string
  readonly storeRoot: string
  readonly dependencyPrefixes: readonly string[]
  readonly wasiEmulations: readonly WasiEmulation[]
  readonly testMemory: TestProgramMemory | undefined
}): void {
  const lines = [
    `add_compile_options(${cmakeList([
      `-ffile-prefix-map=${options.sourceDir}=${SOURCE_PREFIX}/${options.library}`,
      `-ffile-prefix-map=${options.buildDir}=${SOURCE_PREFIX}/${options.library}-build`,
      `-ffile-prefix-map=${options.storeRoot}=${STORE_PREFIX}`,
    ])})`,
  ]
  if (options.target === NATIVE_TARGET) {
    writeFileSync(options.path, `${lines.join("\n")}\n`)
    return
  }
  const waffleToolchain = resolve(runtimeBuildInputs().root, "cmake/waffle-toolchain.cmake")
  lines.unshift(`include("${waffleToolchain}")`)
  // Platform facts CMake's (empty) WASI platform module gets wrong, applied right after project()
  // because the platform setup overwrites them when they come from the toolchain file:
  // - it claims shared-library support, but the store holds static archives only, so upstream
  //   options that default to shared builds fall back to static and an unconditional SHARED
  //   target fails at configure time;
  // - it leaves CMAKE_EXECUTABLE_SUFFIX empty (the Waffle toolchain sets only the per-language
  //   suffixes), so install rules built from it would miss the .wasm files.
  const staticOnly = join(dirname(options.path), "wasi-platform.cmake")
  const platform = [
    "set_property(GLOBAL PROPERTY TARGET_SUPPORTS_SHARED_LIBS FALSE)",
    `set(CMAKE_EXECUTABLE_SUFFIX "${WASM_EXECUTABLE_SUFFIX}")`,
  ]
  writeFileSync(staticOnly, `${platform.join("\n")}\n`)
  lines.push(`set(CMAKE_PROJECT_INCLUDE "${staticOnly}")`)
  if (options.dependencyPrefixes.length > 0) {
    lines.push(`list(APPEND CMAKE_FIND_ROOT_PATH ${cmakeList(options.dependencyPrefixes)})`)
  }
  lines.push(
    `string(APPEND CMAKE_EXE_LINKER_FLAGS_INIT " -Wl,-z,stack-size=${TEST_EXECUTABLE_STACK_BYTES}")`,
  )
  if (options.testMemory?.initialBytes !== undefined) {
    lines.push(
      `string(APPEND CMAKE_EXE_LINKER_FLAGS_INIT " -Wl,--initial-memory=${options.testMemory.initialBytes}")`,
    )
  }
  for (const emulation of options.wasiEmulations) {
    lines.push(`add_compile_definitions(${emulationDefine(emulation)})`)
    for (const language of ["C", "CXX"]) {
      lines.push(
        `string(APPEND CMAKE_${language}_STANDARD_LIBRARIES " ${emulationLibrary(emulation)}")`,
      )
    }
  }
  writeFileSync(options.path, `${lines.join("\n")}\n`)
}

interface BuildRequest {
  readonly library: StaticLibrary
  readonly target: StaticLibraryTarget
  readonly key: string
  readonly entry: string
  readonly storeRoot: string
  readonly lock: StaticLibraryLock
  /** The library's installed transitive dependencies: all its build may see, all its key covers. */
  readonly dependencies: readonly InstalledStaticLibrary[]
  readonly recipe: StaticLibraryRecipe
  /** The caller's environment, for source archives, sysroot provisioning and scratch space. */
  readonly env: NodeJS.ProcessEnv
  /** The resolved host tools and the scrubbed environment every CMake step runs in. */
  readonly host: StaticLibraryHost
  readonly recordSources: RecordSources | undefined
}

/**
 * The installed transitive dependencies of `library`, dependencies first. This exact set feeds
 * CMAKE_PREFIX_PATH, CMAKE_FIND_ROOT_PATH and PKG_CONFIG_LIBDIR, and matches the dependency keys
 * folded into the library's own key; libraries built alongside it stay invisible.
 */
export function installedDependencyClosure(
  library: StaticLibrary,
  lock: StaticLibraryLock,
  installed: ReadonlyMap<StaticLibrary, InstalledStaticLibrary>,
): readonly InstalledStaticLibrary[] {
  return staticLibraryClosure(lock, lock[library].dependencies).map((dependency) => {
    const found = installed.get(dependency)
    assert.ok(found, `${library} needs ${dependency} installed first`)
    return found
  })
}

/** Search paths a build gets for its dependency closure. */
export function dependencySearchPaths(dependencies: readonly InstalledStaticLibrary[]): {
  readonly prefixes: readonly string[]
  readonly pkgConfigLibdir: string
} {
  return {
    prefixes: dependencies.map((dependency) => dependency.prefix),
    pkgConfigLibdir: dependencies
      .map((dependency) => join(dependency.libDir, "pkgconfig"))
      .join(":"),
  }
}

/**
 * Emulations a program linking `library` needs: the recipe's own plus those of its dependencies,
 * whose installed descriptions already carry their full closure.
 */
function linkEmulations(
  recipe: StaticLibraryRecipe,
  dependencies: readonly InstalledStaticLibrary[],
): readonly WasiEmulation[] {
  const inherited = dependencies.flatMap((dependency) => dependency.wasiEmulations)
  return Array.from(new Set(inherited.concat(recipe.wasiEmulations ?? [])))
}

/** The build also links what only the upstream test programs need; consumers never inherit it. */
function buildEmulations(request: BuildRequest): readonly WasiEmulation[] {
  const link = linkEmulations(request.recipe, request.dependencies)
  return Array.from(new Set(link.concat(request.recipe.testWasiEmulations ?? [])))
}

function recipeContext(request: BuildRequest): RecipeContext {
  return {
    target: request.target,
    threaded: request.target === WASI_THREADS_TARGET,
    native: request.target === NATIVE_TARGET,
    testDirectory: guestTestDirectory(request.library),
    prefix: (library) => {
      const installed = request.dependencies.find((dependency) => dependency.library === library)
      assert.ok(installed, `${request.library} recipe references ${library} outside its closure`)
      return installed.prefix
    },
  }
}

interface CmakeDirs {
  readonly source: string
  readonly build: string
  readonly overlay: string
}

/** Configure arguments shared by library builds and consumer projects. */
function baseConfigureArgs(
  dirs: CmakeDirs,
  prefixes: readonly string[],
  toolchain: Toolchain,
): string[] {
  return [
    "-S",
    dirs.source,
    "-B",
    dirs.build,
    "-G",
    "Ninja",
    `-DCMAKE_TOOLCHAIN_FILE=${dirs.overlay}`,
    "-DCMAKE_BUILD_TYPE=Release",
    `-DCMAKE_C_FLAGS_RELEASE=${RELEASE_FLAGS}`,
    `-DCMAKE_CXX_FLAGS_RELEASE=${RELEASE_FLAGS}`,
    `-DCMAKE_PREFIX_PATH=${prefixes.join(";")}`,
    // The user and system package registries live outside every key input.
    "-DCMAKE_FIND_USE_PACKAGE_REGISTRY=OFF",
    "-DCMAKE_FIND_USE_SYSTEM_PACKAGE_REGISTRY=OFF",
    // CMake 4 refuses projects declaring cmake_minimum_required below 3.5 (brotli 1.0.10,
    // libjpeg-turbo 2.1.3); older CMake releases ignore this variable.
    `-DCMAKE_POLICY_VERSION_MINIMUM=${CMAKE_POLICY_VERSION_MINIMUM}`,
  ].concat(toolchain.cmakeArgs)
}

function configureArgs(
  request: BuildRequest,
  recipe: StaticLibraryRecipe,
  dirs: CmakeDirs,
  toolchain: Toolchain,
): string[] {
  const { prefixes } = dependencySearchPaths(request.dependencies)
  const source = recipe.cmakeSourceDir ? join(dirs.source, recipe.cmakeSourceDir) : dirs.source
  return baseConfigureArgs({ ...dirs, source }, prefixes, toolchain).concat(
    [
      `-DCMAKE_INSTALL_PREFIX=${join(request.entry, STORE_LAYOUT.PREFIX)}`,
      // STRING, not PATH: a relative PATH cache value is made absolute against the build
      // directory by upstreams that redeclare it (libjpeg-turbo ships its own GNUInstallDirs).
      "-DCMAKE_INSTALL_LIBDIR:STRING=lib",
      "-DBUILD_SHARED_LIBS=OFF",
    ],
    recipe.cmakeOptions(recipeContext(request)),
  )
}

function stageTests(
  request: BuildRequest,
  recipe: StaticLibraryRecipe,
  dirs: { readonly source: string; readonly build: string },
  testsDir: string,
): void {
  assert.ok(request.target !== NATIVE_TARGET, "native builds carry no runtime tests")
  mkdirSync(testsDir, { recursive: true })
  for (const [name, program] of Object.entries(recipe.testPrograms ?? {})) {
    copyFileSync(join(dirs.build, program.output), join(testsDir, `${name}.wasm`))
  }
  for (const [name, path] of Object.entries(recipe.testData ?? {})) {
    cpSync(join(dirs.source, path), join(testsDir, name), { recursive: true })
  }
}

async function buildLibrary(request: BuildRequest): Promise<void> {
  const recipe = request.recipe
  const source = await prepareSource(request.library, request.lock[request.library], request.env)
  if (!request.recordSources) {
    const pin = request.lock[request.library].archiveSha256
    verifyCompiledNotices(staticLibraryUpstream(repoRoot, request.library), { pin, root: source })
  }
  const toolchain =
    request.target === NATIVE_TARGET
      ? nativeToolchain(request.host)
      : wasmToolchain(request.target, request.env, request.host, recipe.testMemory)
  const scratch = mkdtempSync(join(scratchBase(request.env), `waffle-static-${request.library}-`))
  const stage = `${request.entry}.staging-${process.pid}`
  try {
    const dirs = {
      source,
      build: join(scratch, "build"),
      overlay: join(scratch, "toolchain.cmake"),
    }
    writeToolchainOverlay({
      path: dirs.overlay,
      target: request.target,
      library: request.library,
      sourceDir: source,
      buildDir: dirs.build,
      storeRoot: request.storeRoot,
      dependencyPrefixes: dependencySearchPaths(request.dependencies).prefixes,
      wasiEmulations: buildEmulations(request),
      testMemory: toolchain.wasm?.testMemory,
    })
    const env = pkgConfigEnv(request.host.env, request.dependencies)
    const cmake = request.host.tools.cmake
    run(cmake, configureArgs(request, recipe, dirs, toolchain), scratch, env)
    const native = request.target === NATIVE_TARGET
    const testTargets = native ? [] : Object.values(recipe.testPrograms ?? {}).map((t) => t.target)
    const targets = Array.from(new Set(recipe.libraryTargets.concat(testTargets)))
    // A header-only library with no test programs has nothing to compile; install copies it.
    if (targets.length > 0) buildTargets(request.host, dirs.build, targets, scratch, env)
    const destdir = join(stage, "destdir")
    run(cmake, ["--install", dirs.build], scratch, { ...env, DESTDIR: destdir })
    renameSync(join(destdir, request.entry, STORE_LAYOUT.PREFIX), join(stage, STORE_LAYOUT.PREFIX))
    rmSync(destdir, { recursive: true, force: true })
    for (const dir of NON_LINK_INSTALL_DIRS) {
      rmSync(join(stage, STORE_LAYOUT.PREFIX, dir), { recursive: true, force: true })
    }
    for (const output of recipe.outputs) {
      assert.ok(
        existsSync(join(stage, STORE_LAYOUT.PREFIX, output)),
        `${request.library} lacks ${output}`,
      )
    }
    checkSources(request, dirs, join(stage, STORE_LAYOUT.PREFIX, "include"))
    if (!native) stageTests(request, recipe, dirs, join(stage, STORE_LAYOUT.TESTS))
    writeStoreReceipt(stage, { library: request.library, target: request.target, key: request.key })
    mkdirSync(dirname(request.entry), { recursive: true })
    publishDirectory(stage, request.entry, () => verifyStoreEntry(request.entry, request.key))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
    rmSync(stage, { recursive: true, force: true })
  }
}

/** Hand what a finished build read to the recorder, or check it against the tracked list. */
function checkSources(
  request: BuildRequest,
  dirs: { readonly source: string; readonly build: string },
  includeDir: string,
): void {
  // Native builds link test oracles that never ship, and may pick other source files.
  if (request.target === NATIVE_TARGET) return
  const sources = librarySources({
    ninja: request.host.tools.ninja,
    buildDir: dirs.build,
    sourceDir: dirs.source,
    targets: request.recipe.libraryTargets,
    includeDir,
  })
  if (request.recordSources) request.recordSources(request.library, dirs.source, sources)
  else assertLibrarySourcesRecorded(staticLibraryUpstream(repoRoot, request.library), sources)
}

function buildTargets(
  host: StaticLibraryHost,
  buildDir: string,
  targets: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): void {
  const parallel = String(availableParallelism())
  run(
    host.tools.cmake,
    ["--build", buildDir, "--parallel", parallel, "--target"].concat(targets),
    cwd,
    env,
  )
}

/** pkg-config sees only the given installed libraries, never the build machine's. */
function pkgConfigEnv(
  hostEnv: NodeJS.ProcessEnv,
  libraries: readonly InstalledStaticLibrary[],
): NodeJS.ProcessEnv {
  const { pkgConfigLibdir } = dependencySearchPaths(libraries)
  return { ...hostEnv, PKG_CONFIG_LIBDIR: pkgConfigLibdir, PKG_CONFIG_PATH: "" }
}

/**
 * Build or reuse every library in the closure of `libraries` for one target, dependencies
 * first. Store entries are addressed by exact-input key and re-hashed on every reuse.
 */
export async function ensureStaticLibraries(
  libraries: readonly StaticLibrary[],
  target: StaticLibraryTarget,
  options: EnsureOptions = {},
): Promise<ReadonlyMap<StaticLibrary, InstalledStaticLibrary>> {
  const env = options.env ?? process.env
  const host = staticLibraryHost(target, repoRoot, env)
  const storeRoot = options.storeRoot ?? defaultStoreRoot(env)
  const lock = readStaticLibraryLock(repoRoot)
  const keys = staticLibraryCacheKeys(libraries, target, { root: repoRoot, storeRoot, env, lock })
  const installed = new Map<StaticLibrary, InstalledStaticLibrary>()
  for (const [library, key] of keys) {
    const entry = storeEntryPath(storeRoot, target, library, key)
    const recipe = await loadRecipe(library)
    const dependencies = installedDependencyClosure(library, lock, installed)
    if (!existsSync(entry)) {
      await buildLibrary({
        library,
        target,
        key,
        entry,
        storeRoot,
        lock,
        dependencies,
        recipe,
        env,
        host,
        recordSources: options.recordSources,
      })
    }
    verifyStoreEntry(entry, key)
    const emulations = linkEmulations(recipe, dependencies)
    installed.set(library, describe(library, target, key, entry, emulations))
  }
  return installed
}

/**
 * Build `libraries/<library>/consumer` in the scrubbed build environment against the store
 * entries of the library and its declared dependency closure (taken from `installed`, as
 * `ensureStaticLibraries` returns it), the way a downstream CMake project links the package:
 * through its exported CMake config or pkg-config file and the emulations it declares. Returns
 * the linked program, written to `outputDir`.
 */
export async function buildConsumer(
  library: StaticLibrary,
  installed: ReadonlyMap<StaticLibrary, InstalledStaticLibrary>,
  outputDir: string,
  options: EnsureOptions = {},
): Promise<string> {
  const env = options.env ?? process.env
  const own = installed.get(library)
  assert.ok(own, `${library} is not installed`)
  assert.ok(own.target !== NATIVE_TARGET, "consumer programs run on the Waffle runtime")
  const host = staticLibraryHost(own.target, repoRoot, env)
  const recipe = await loadRecipe(library)
  const toolchain = wasmToolchain(own.target, env, host, recipe.testMemory)
  const scratch = mkdtempSync(join(scratchBase(env), `waffle-consumer-${library}-`))
  try {
    const dirs = {
      source: resolve(staticLibsPackageRoot, "libraries", library, CONSUMER_DIRECTORY),
      build: join(scratch, "build"),
      overlay: join(scratch, "toolchain.cmake"),
    }
    // The library and its declared closure, as a downstream project would see them.
    const visible = installedDependencyClosure(
      library,
      readStaticLibraryLock(repoRoot),
      installed,
    ).concat(own)
    const { prefixes } = dependencySearchPaths(visible)
    writeToolchainOverlay({
      path: dirs.overlay,
      target: own.target,
      library,
      sourceDir: dirs.source,
      buildDir: dirs.build,
      storeRoot: options.storeRoot ?? defaultStoreRoot(env),
      dependencyPrefixes: prefixes,
      wasiEmulations: own.wasiEmulations,
      testMemory: toolchain.wasm?.testMemory,
    })
    const consumerEnv = pkgConfigEnv(host.env, visible)
    run(host.tools.cmake, baseConfigureArgs(dirs, prefixes, toolchain), scratch, consumerEnv)
    buildTargets(host, dirs.build, [CONSUMER_PROGRAM], scratch, consumerEnv)
    mkdirSync(outputDir, { recursive: true })
    const program = join(outputDir, `${CONSUMER_PROGRAM}${WASM_EXECUTABLE_SUFFIX}`)
    copyFileSync(join(dirs.build, `${CONSUMER_PROGRAM}${WASM_EXECUTABLE_SUFFIX}`), program)
    return program
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
