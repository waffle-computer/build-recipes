import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { runtimeBuildInputs } from "@waffle-os/runtime/tooling"
import { readCommittedSdkLock } from "../runtime-bootstrap.ts"
import {
  fileSha256,
  hashDirectoryTree,
  measureHostTool,
  measureWasiSdk,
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

export interface StaticLibraryKeyOptions {
  readonly root: string
  readonly storeRoot: string
  readonly env?: NodeJS.ProcessEnv
  readonly lock?: StaticLibraryLock
}

function staticLibraryToolchains(
  root: string,
  env: NodeJS.ProcessEnv,
  target: StaticLibraryTarget,
) {
  const cmake = measureHostTool("cmake", ["--version"], root, env)
  const ninja = measureHostTool("ninja", ["--version"], root, env)
  if (target === NATIVE_TARGET) {
    return { cmake, ninja, cc: measureHostTool("cc", ["--version"], root, env) }
  }
  return { cmake, ninja, wasiSdk: measureWasiSdk(root, env, [target]) }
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
  const env = options.env ?? process.env
  const lock = options.lock ?? readStaticLibraryLock(root)
  const sdkInputs = runtimeBuildInputs()
  const shared = sha256(
    JSON.stringify({
      schema: "waffle-static-library-key/v1",
      target,
      host: { platform: process.platform, arch: process.arch },
      storeRoot: resolve(options.storeRoot),
      sdkLock: readCommittedSdkLock(root),
      sdkRuntime: { version: sdkInputs.version, revision: sdkInputs.revision },
      toolchains: staticLibraryToolchains(root, env, target),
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
