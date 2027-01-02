import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import {
  hasSysrootOutputs,
  runtimeBuildInputs,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import { cPathMap } from "../../../tools/offline/build-paths.ts"
import type { StaticLibraryHost } from "../../../tools/staged-cache/static-library-key.ts"
import { NATIVE_TARGET, type StaticLibraryTarget } from "../../../tools/static-libraries.ts"
import { repoRoot } from "./paths.ts"
import type { WasiEmulation } from "./recipe.ts"

/**
 * The CMake cross build every upstream CMake project in this repository shares: the static
 * libraries, their consumer projects, and programs that link them.
 */

const RELEASE_FLAGS = "-O2 -DNDEBUG"
const COMMAND_TIMEOUT_SECONDS = 1800
const CMAKE_POLICY_VERSION_MINIMUM = "3.5"
export const WASM_EXECUTABLE_SUFFIX = ".wasm"

export function runTool(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutSeconds = COMMAND_TIMEOUT_SECONDS,
): void {
  execFileSync("timeout", ["--kill-after=5s", `${timeoutSeconds}s`, command].concat(args), {
    cwd,
    env,
    stdio: ["ignore", "inherit", "inherit"],
  })
}

export interface Toolchain {
  readonly cmakeArgs: readonly string[]
  readonly wasm?: { readonly sysroot: string; readonly sdk: string }
}

/**
 * Provision the pinned sysroots with the caller's environment (release downloads may need a
 * token), then resolve the toolchain from the scrubbed build environment.
 */
export function wasmToolchain(
  target: WasiTarget,
  env: NodeJS.ProcessEnv,
  host: StaticLibraryHost,
  maxMemoryBytes: number,
  hydratedSysroot?: string,
): Toolchain {
  const recipe = { root: repoRoot, waffle: runtimeBuildInputs().root, target, cpp: true }
  if (hydratedSysroot === undefined) {
    const [command, args] = wasiSysrootCommand({ ...recipe, env })
    execFileSync(command, args, { cwd: repoRoot, env, stdio: "inherit" })
  } else {
    assert(
      hasSysrootOutputs(hydratedSysroot, target, true),
      `Incomplete offline sysroot for ${target}`,
    )
  }
  const config = wasiBuildConfiguration({ ...recipe, env: host.env, sysroot: hydratedSysroot })
  return {
    cmakeArgs: [
      `-DCMAKE_MAKE_PROGRAM=${host.tools.ninja}`,
      `-DWAFFLE_SDK_PATH=${config.sdk}`,
      `-DWAFFLE_SYSROOT=${config.sysroot}`,
      `-DWAFFLE_TARGET=${target}`,
      `-DWAFFLE_MAX_MEMORY=${maxMemoryBytes}`,
    ],
    wasm: { sysroot: config.sysroot, sdk: config.sdk },
  }
}

/** Native builds name the measured host compilers instead of letting CMake search PATH. */
export function nativeToolchain(host: StaticLibraryHost): Toolchain {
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

/** Link flag for an emulation a linked static library declares. */
function emulationLibrary(emulation: WasiEmulation): string {
  return `-lwasi-emulated-${emulation}`
}

function cmakeList(values: readonly string[]): string {
  return values.map((value) => `"${value}"`).join(" ")
}

/** Executable link settings; archives carry none of them. */
export interface ExecutableLink {
  readonly stackBytes: number
  readonly initialMemoryBytes?: number | undefined
}

export interface ToolchainOverlay {
  readonly path: string
  readonly target: StaticLibraryTarget
  /** Build-machine directories and the stable names that replace them in compiled output. */
  readonly pathMaps: readonly (readonly [directory: string, name: string])[]
  readonly dependencyPrefixes: readonly string[]
  readonly wasiEmulations: readonly WasiEmulation[]
  readonly link: ExecutableLink
}

/**
 * Per-build toolchain overlay: the shared Waffle toolchain (Wasm only), dependency prefixes as
 * extra find roots, the executables' stack and initial memory, and path maps so output carries no
 * build-machine paths.
 */
export function writeToolchainOverlay(options: ToolchainOverlay): void {
  const maps = options.pathMaps.map(([directory, name]) => cPathMap(directory, name))
  const lines = [`add_compile_options(${cmakeList(maps)})`]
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
  const { stackBytes, initialMemoryBytes } = options.link
  lines.push(`string(APPEND CMAKE_EXE_LINKER_FLAGS_INIT " -Wl,-z,stack-size=${stackBytes}")`)
  if (initialMemoryBytes !== undefined) {
    lines.push(
      `string(APPEND CMAKE_EXE_LINKER_FLAGS_INIT " -Wl,--initial-memory=${initialMemoryBytes}")`,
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

export interface CmakeDirs {
  readonly source: string
  readonly build: string
  readonly overlay: string
}

/** Configure arguments every project shares. */
export function baseConfigureArgs(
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

/** pkg-config sees only `libdir` (colon-separated directories), never the build machine's. */
export function pkgConfigEnv(hostEnv: NodeJS.ProcessEnv, libdir: string): NodeJS.ProcessEnv {
  return { ...hostEnv, PKG_CONFIG_LIBDIR: libdir, PKG_CONFIG_PATH: "" }
}
