import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
import { resolveHostTool } from "../../../tools/staged-cache/primitives.ts"
import {
  staticLibraryHost,
  type StaticLibraryHost,
} from "../../../tools/staged-cache/static-library-key.ts"
import {
  baseConfigureArgs,
  pkgConfigEnv,
  runTool,
  wasmToolchain,
  writeToolchainOverlay,
  type CmakeDirs,
} from "../../static-libs/scripts/cmake-toolchain.ts"
import { STORE_PREFIX } from "../../static-libs/scripts/static-libs.ts"
import {
  ensureBlenderDependencies,
  LIBRARIES_ROOT,
  type InstalledDependencies,
} from "./dependencies.ts"
import { assertGeneratorsEmulated } from "./generator-commands.ts"
import {
  BLENDER_IMAGE_LIMIT_MB,
  BLENDER_INITIAL_MEMORY_BYTES,
  BLENDER_INSTALL_PREFIX,
  BLENDER_MAX_MEMORY_BYTES,
  BLENDER_STACK_BYTES,
  blenderFeatures,
} from "./options.ts"
import { packageRoot, repoRoot, workRoot } from "./lock.ts"
import { prepareBlenderSource } from "./source.ts"

const SOURCE_PREFIX = "/usr/src/blender"
const GENERATOR_RUNNER = join(packageRoot, "scripts/run-generator.ts")

export interface ConfiguredBlender {
  readonly noticePrefixes: readonly string[]
  readonly dirs: CmakeDirs
  readonly host: StaticLibraryHost
  /** The scrubbed environment every configure and build step runs in. */
  readonly env: NodeJS.ProcessEnv
}

/**
 * CMake runs each Wasm program a build step needs (Blender's code generators, and configure
 * checks) through this command. The program gets copies of the files below the work directory that its
 * arguments name, at the same paths, and what it writes there is copied back.
 */
export function generatorEmulator(node: string): readonly string[] {
  return [node, "--disable-warning=ExperimentalWarning", GENERATOR_RUNNER, workRoot, "--"]
}

/**
 * BLENDER_CCACHE names a ccache program that keeps compiled objects between builds, in CCACHE_DIR.
 * The settings are arguments because the scrubbed build environment passes no variables on.
 */
function compilerCache(env: NodeJS.ProcessEnv): readonly string[] {
  const { BLENDER_CCACHE: ccache, CCACHE_DIR: directory } = env
  if (ccache === undefined) return []
  assert.ok(directory, "Set CCACHE_DIR for BLENDER_CCACHE")
  // A freshly unpacked compiler has new file times, so compare its content.
  const launcher = [ccache, `cache_dir=${directory}`, "compiler_check=content"].join(";")
  return ["C", "CXX"].map((language) => `-DCMAKE_${language}_COMPILER_LAUNCHER=${launcher}`)
}

function blenderConfigureArgs(
  emulator: readonly string[],
  python: string,
  dependencies: InstalledDependencies,
): readonly string[] {
  return [
    `-DCMAKE_INSTALL_PREFIX=${BLENDER_INSTALL_PREFIX}`,
    `-DBLENDER_IMAGE_LIMIT_MB=${BLENDER_IMAGE_LIMIT_MB}`,
    `-DCMAKE_CROSSCOMPILING_EMULATOR=${emulator.join(";")}`,
    "-DWAFFLE_SOCKETS=ON",
    "-DWAFFLE_LOCKS=ON",
    // Build scripts run on the host Python; the guest's is the one Blender embeds.
    `-DPYTHON_EXECUTABLE=${python}`,
  ].concat(dependencies.cmakeOptions, blenderFeatures())
}

/** Configure the build directory that Ninja will use for Blender. */
export function configureBlenderTree(
  cmake: string,
  build: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): void {
  // A library whose files change only in content keeps its path, so CMake would go on using what it
  // cached about the old one. Reset CMake discovery and its source root, keeping Ninja outputs and the compiler cache.
  runTool(cmake, ["--fresh"].concat(args), dirname(build), env)
}

/** Prepare the source and every dependency, then configure one Ninja build tree. */
export async function configureBlender(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ConfiguredBlender> {
  const dependencies = await ensureBlenderDependencies(env)
  const source = await prepareBlenderSource(env)
  const dirs: CmakeDirs = {
    source,
    build: join(workRoot, "build"),
    overlay: join(workRoot, "toolchain.cmake"),
  }
  mkdirSync(dirs.build, { recursive: true })
  const host = staticLibraryHost(WASI_THREADS_TARGET, repoRoot, env)
  const toolchain = wasmToolchain(WASI_THREADS_TARGET, env, host, BLENDER_MAX_MEMORY_BYTES)
  writeToolchainOverlay({
    path: dirs.overlay,
    target: WASI_THREADS_TARGET,
    pathMaps: [
      [dirs.source, SOURCE_PREFIX],
      [dirs.build, `${SOURCE_PREFIX}-build`],
      [LIBRARIES_ROOT, STORE_PREFIX],
    ],
    dependencyPrefixes: dependencies.prefixes,
    wasiEmulations: dependencies.wasiEmulations,
    link: {
      stackBytes: BLENDER_STACK_BYTES,
      initialMemoryBytes: BLENDER_INITIAL_MEMORY_BYTES,
    },
  })
  const buildEnv = pkgConfigEnv(host.env, dependencies.pkgConfigDirs.join(":"))
  const emulator = generatorEmulator(resolveHostTool("node", repoRoot, env))
  const python = resolveHostTool("python3", repoRoot, env)
  configureBlenderTree(
    host.tools.cmake,
    dirs.build,
    baseConfigureArgs(dirs, dependencies.prefixes, toolchain).concat(
      blenderConfigureArgs(emulator, python, dependencies),
      compilerCache(env),
    ),
    buildEnv,
  )
  const ninja = readFileSync(join(dirs.build, "build.ninja"), "utf8")
  const generators = assertGeneratorsEmulated(ninja, emulator)
  console.log(`Generators run as Wasm programs: ${generators.join(", ")}`)
  return { dirs, host, env: buildEnv, noticePrefixes: dependencies.noticePrefixes }
}
