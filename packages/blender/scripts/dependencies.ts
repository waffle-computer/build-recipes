import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
import { BLENDER_STATIC_LIBRARIES, type StaticLibrary } from "../../../tools/static-libraries.ts"
import { buildEpoxy } from "../../epoxy-wink/scripts/build-epoxy.ts"
import { ensureLibpython, PYTHON_ABI } from "../../python/scripts/libpython.ts"
import { WASI_EMULATION, type WasiEmulation } from "../../static-libs/scripts/recipe.ts"
import { ensureStaticLibraries } from "../../static-libs/scripts/static-libs.ts"
import { buildWebGpuSdk } from "../../webgpu-sdk/scripts/build-sdk.ts"
import { buildWink } from "../../wink/scripts/build-wink.ts"

export const BLENDER_TARGET = WASI_THREADS_TARGET

/** Emulations Blender's own code calls, besides those its libraries declare. */
const BLENDER_WASI_EMULATIONS: readonly WasiEmulation[] = [
  WASI_EMULATION.MMAN,
  WASI_EMULATION.PROCESS_CLOCKS,
]

/** Placeholder `getpid` CPython's own link uses. The toolchain links Waffle's real one. */
const GETPID_PLACEHOLDER = "-lwasi-emulated-getpid"

/** A set of installed libraries, as one CMake configure sees them. */
export interface InstalledDependencies {
  /** Install prefixes CMake searches for packages, headers and libraries. */
  readonly prefixes: readonly string[]
  readonly noticePrefixes: readonly string[]
  readonly pkgConfigDirs: readonly string[]
  readonly wasiEmulations: readonly WasiEmulation[]
  /** Cache entries for libraries Blender's find modules cannot locate by prefix. */
  readonly cmakeOptions: readonly string[]
}

export async function installStaticLibraries(
  libraries: readonly StaticLibrary[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<InstalledDependencies> {
  const installed = await ensureStaticLibraries(libraries, BLENDER_TARGET, { env })
  const entries = Array.from(installed.values())
  return {
    prefixes: entries.map((entry) => entry.prefix),
    noticePrefixes: [],
    pkgConfigDirs: entries.map((entry) => join(entry.libDir, "pkgconfig")),
    wasiEmulations: entries.flatMap((entry) => entry.wasiEmulations),
    cmakeOptions: [],
  }
}

async function installPython(env: NodeJS.ProcessEnv): Promise<InstalledDependencies> {
  const python = await ensureLibpython(env)
  const libraries = python.libraries.filter((library) => library !== GETPID_PLACEHOLDER)
  return {
    prefixes: [python.prefix],
    noticePrefixes: [],
    pkgConfigDirs: [],
    wasiEmulations: [],
    cmakeOptions: [
      `-DPYTHON_VERSION=${PYTHON_ABI}`,
      `-DPYTHON_ROOT_DIR=${python.prefix}`,
      `-DPYTHON_INCLUDE_DIR=${python.includeDir}`,
      `-DPYTHON_INCLUDE_CONFIG_DIR=${python.includeDir}`,
      `-DPYTHON_LIBRARY=${libraries.join(";")}`,
      `-DPYTHON_LIBPATH=${join(python.prefix, "lib")}`,
      // Extension modules are built in: no module loads symbols back out of the program.
      "-DPYTHON_LINKFLAGS=",
    ],
  }
}

/** OpenGL on WebGPU (epoxy over Wink) and the Wayland client libraries. */
async function installWindowSystem(): Promise<InstalledDependencies> {
  const epoxy = (await buildEpoxy()).targets[BLENDER_TARGET]
  assert.ok(epoxy, `epoxy was not built for ${BLENDER_TARGET}`)
  const wink = buildWink(BLENDER_TARGET)
  const sdk = await buildWebGpuSdk()
  const webgpu = sdk.targets[BLENDER_TARGET]
  const wayland = sdk.wayland.targets[BLENDER_TARGET]
  assert.ok(wayland, `The Wayland SDK was not built for ${BLENDER_TARGET}`)
  return {
    // FindPkgConfig resolves each `-l` through find_library, which only looks inside prefixes.
    prefixes: [epoxy.prefixDir, wink.outDir].concat(
      sdk.includeDirs,
      sdk.wayland.includeDir,
      wayland.libDir,
    ),
    noticePrefixes: [
      epoxy.prefixDir,
      wink.outDir,
      dirname(wink.libWinkTintPath),
      webgpu.outDir,
      wayland.libDir,
    ],
    pkgConfigDirs: [wayland.pkgConfigDir],
    wasiEmulations: [],
    cmakeOptions: [
      `-DEPOXY_ROOT_DIR=${epoxy.prefixDir}`,
      `-DWINK_INCLUDE_DIR=${wink.includeDir}`,
      `-DWINK_LIBRARY=${wink.libWinkPath}`,
      `-DWINK_TINT_LIBRARY=${wink.libWinkTintPath}`,
      `-DWAFFLE_WEBGPU_LIBRARY=${webgpu.webgpuLib}`,
      `-DWAFFLE_WEBGPU_WAYLAND_LIBRARY=${webgpu.waylandLib}`,
    ],
  }
}

export function mergeDependencies(sets: readonly InstalledDependencies[]): InstalledDependencies {
  return {
    prefixes: sets.flatMap((set) => set.prefixes),
    noticePrefixes: sets.flatMap((set) => set.noticePrefixes),
    pkgConfigDirs: sets.flatMap((set) => set.pkgConfigDirs),
    wasiEmulations: Array.from(new Set(sets.flatMap((set) => set.wasiEmulations))),
    cmakeOptions: sets.flatMap((set) => set.cmakeOptions),
  }
}

/** Build or reuse every library Blender links. `staticLibraries` defaults to the full list. */
export async function ensureBlenderDependencies(
  env: NodeJS.ProcessEnv = process.env,
  staticLibraries: readonly StaticLibrary[] = BLENDER_STATIC_LIBRARIES,
): Promise<InstalledDependencies> {
  return mergeDependencies([
    {
      prefixes: [],
      noticePrefixes: [],
      pkgConfigDirs: [],
      wasiEmulations: BLENDER_WASI_EMULATIONS,
      cmakeOptions: [],
    },
    await installStaticLibraries(staticLibraries, env),
    await installPython(env),
    await installWindowSystem(),
  ])
}
