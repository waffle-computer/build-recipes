import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { runtimeBuildInputs, wasiBuildConfiguration } from "@waffle-os/runtime/tooling"
import { readCommittedSdkLock } from "../runtime-bootstrap.ts"
import {
  fileSha256,
  fingerprintHostTool,
  hashDirectoryTree,
  measureWasiSdk,
  resolveHostTool,
  sha256,
} from "./primitives.ts"
import {
  NATIVE_TARGET,
  readStaticLibraryLock,
  STATIC_LIBS_DRIVER_FILES,
  STATIC_LIBS_DRIVER_TREES,
  staticLibraryClosure,
  staticLibraryDirectory,
  type StaticLibrary,
  type StaticLibraryLock,
  type StaticLibraryTarget,
} from "../static-libraries.ts"

/** Host tools a static-library build runs, by the command name that selects them. */
export const STATIC_LIBRARY_HOST_TOOL = {
  CMAKE: "cmake",
  NINJA: "ninja",
  CC: "cc",
  CXX: "c++",
} as const
type StaticLibraryHostTool =
  (typeof STATIC_LIBRARY_HOST_TOOL)[keyof typeof STATIC_LIBRARY_HOST_TOOL]
const VERSION_ARGS = ["--version"] as const

/** Absolute paths of the resolved host tools; native builds also name their C and C++ compilers. */
export type StaticLibraryHostTools = Readonly<Partial<Record<StaticLibraryHostTool, string>>> & {
  readonly cmake: string
  readonly ninja: string
}

/**
 * Variables a static-library build inherits: scratch space the build maps away and the home
 * directory. Every tool is invoked by absolute path, so nothing else, MISE_* included, passes.
 */
const INHERITED_BUILD_ENV = ["HOME", "TMPDIR"] as const
/** Directories after the CMake and Ninja binaries on the build PATH, for upstream build scripts. */
export const STATIC_LIBRARY_SYSTEM_PATH = ["/usr/local/bin", "/usr/bin", "/bin"] as const
/** Pinned for every build so compilers embed no host time, zone or locale. */
export const STATIC_LIBRARY_FIXED_ENV = {
  SOURCE_DATE_EPOCH: "0",
  TZ: "UTC",
  LC_ALL: "C",
} as const
/** A C library of one's own, which takes the place of the pinned one and is part of every key. */
const DEV_SYSROOT = "WAFFLE_DEV_SYSROOT"

/** How one target's static libraries are built on this host: the tools and their environment. */
export interface StaticLibraryHost {
  readonly tools: StaticLibraryHostTools
  /**
   * The environment every configure, build, install and key measurement runs in. Compiler and
   * linker flags, CC/CXX, CMake, pkg-config and mise variables, include and library search paths
   * and everything else ambient are dropped, so the store key covers every input.
   */
  readonly env: NodeJS.ProcessEnv
}

/**
 * Resolve the host tools under the caller's environment (following mise shims to the binaries
 * they select), then derive the scrubbed build environment from them.
 */
export function staticLibraryHost(
  target: StaticLibraryTarget,
  root: string,
  env: NodeJS.ProcessEnv,
): StaticLibraryHost {
  const resolveTool = (tool: StaticLibraryHostTool) => resolveHostTool(tool, root, env)
  const cmake = resolveTool(STATIC_LIBRARY_HOST_TOOL.CMAKE)
  const ninja = resolveTool(STATIC_LIBRARY_HOST_TOOL.NINJA)
  const inherited = Object.entries(env).filter(
    ([name, value]) =>
      value !== undefined && (INHERITED_BUILD_ENV as readonly string[]).includes(name),
  )
  const path = Array.from(
    new Set([dirname(cmake), dirname(ninja)].concat(STATIC_LIBRARY_SYSTEM_PATH)),
  ).join(":")
  const buildEnv: NodeJS.ProcessEnv = Object.assign(
    Object.fromEntries(inherited),
    { PATH: path },
    STATIC_LIBRARY_FIXED_ENV,
  )
  if (target === NATIVE_TARGET) {
    const tools = {
      cmake,
      ninja,
      cc: resolveTool(STATIC_LIBRARY_HOST_TOOL.CC),
      "c++": resolveTool(STATIC_LIBRARY_HOST_TOOL.CXX),
    }
    return { tools, env: buildEnv }
  }
  const sdk = wasiBuildConfiguration({ root, waffle: runtimeBuildInputs().root, env, target }).sdk
  const devSysroot = env[DEV_SYSROOT]
  const wasiEnv = devSysroot
    ? { WASI_SDK_PATH: sdk, [DEV_SYSROOT]: devSysroot }
    : { WASI_SDK_PATH: sdk }
  return { tools: { cmake, ninja }, env: Object.assign(buildEnv, wasiEnv) }
}

export interface StaticLibraryKeyOptions {
  readonly root: string
  readonly storeRoot: string
  readonly env?: NodeJS.ProcessEnv
  readonly lock?: StaticLibraryLock
}

function staticLibraryToolchains(
  root: string,
  host: StaticLibraryHost,
  target: StaticLibraryTarget,
) {
  const fingerprints = Object.fromEntries(
    Object.entries(host.tools).map(([tool, path]) => [
      tool,
      fingerprintHostTool(tool, path, VERSION_ARGS, root, host.env),
    ]),
  )
  if (target === NATIVE_TARGET) return fingerprints
  const wasiSdk = measureWasiSdk(root, host.env, [target])
  const devSysroot = host.env[DEV_SYSROOT]
  if (!devSysroot) return Object.assign(fingerprints, { wasiSdk })
  return Object.assign(fingerprints, {
    wasiSdk,
    devSysroot: hashDirectoryTree(resolve(devSysroot, target)),
  })
}

/**
 * Exact-input keys for a static-library closure on one target. A key covers the library's pin,
 * recipe tree, the shared driver, the measured toolchain, the store location and, recursively,
 * the keys of its dependencies. It reads files from disk, so it also works in a hydrated
 * corresponding-source tree without Git metadata.
 */
export function staticLibraryCacheKeys(
  libraries: readonly StaticLibrary[],
  target: StaticLibraryTarget,
  options: StaticLibraryKeyOptions,
): ReadonlyMap<StaticLibrary, string> {
  const root = realpathSync(resolve(options.root))
  const host = staticLibraryHost(target, root, options.env ?? process.env)
  const lock = options.lock ?? readStaticLibraryLock(root)
  const sdkInputs = runtimeBuildInputs()
  const shared = sha256(
    JSON.stringify({
      schema: "waffle-static-library-key/v3",
      target,
      host: { platform: process.platform, arch: process.arch },
      storeRoot: resolve(options.storeRoot),
      sdkLock: readCommittedSdkLock(root),
      sdkRuntime: { version: sdkInputs.version, revision: sdkInputs.revision },
      toolchains: staticLibraryToolchains(root, host, target),
      fixedEnv: STATIC_LIBRARY_FIXED_ENV,
      systemPath: STATIC_LIBRARY_SYSTEM_PATH,
      driverFiles: STATIC_LIBS_DRIVER_FILES.map((path) => fileSha256(resolve(root, path))),
      driverTrees: STATIC_LIBS_DRIVER_TREES.map((path) => hashDirectoryTree(resolve(root, path))),
    }),
  )
  const keys = new Map<StaticLibrary, string>()
  for (const library of staticLibraryClosure(lock, libraries)) {
    const pin = lock[library]
    assert.ok(pin.targets.includes(target), `${library} is not pinned for ${target}`)
    keys.set(
      library,
      sha256(
        JSON.stringify({
          shared,
          library,
          pin,
          recipe: hashDirectoryTree(resolve(root, staticLibraryDirectory(library))),
          dependencies: pin.dependencies.map((dependency) => keys.get(dependency)),
        }),
      ),
    )
  }
  return keys
}
