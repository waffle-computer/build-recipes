import assert from "node:assert/strict"
import { resolve } from "node:path"
import type { WasiTarget } from "@waffle-os/runtime/tooling"
import { staticLibraryCacheKeys } from "../../../tools/staged-cache/static-library-key.ts"
import { STATIC_LIBRARY } from "../../../tools/static-libraries.ts"
import { defaultStoreRoot, ensureStaticLibraries } from "../../static-libs/scripts/static-libs.ts"
import { STORE_LAYOUT, storeEntryPath } from "../../static-libs/scripts/store.ts"

const repositoryRoot = resolve(import.meta.dirname, "../../..")

export const PYTHON_LIBRARIES = [
  STATIC_LIBRARY.ZLIB,
  STATIC_LIBRARY.BZIP2,
  STATIC_LIBRARY.SQLITE,
] as const

export type PythonLibrary = (typeof PYTHON_LIBRARIES)[number]

/** Install prefix of every packages/static-libs library CPython links. */
export type PythonLibraryPrefixes = Readonly<Record<PythonLibrary, string>>

/** The archive each library installs, and the prefix of the configure variables that select it. */
const LINK: Readonly<
  Record<PythonLibrary, { readonly variable: string; readonly archive: string }>
> = {
  [STATIC_LIBRARY.ZLIB]: { variable: "ZLIB", archive: "libz.a" },
  [STATIC_LIBRARY.BZIP2]: { variable: "BZIP2", archive: "libbz2.a" },
  [STATIC_LIBRARY.SQLITE]: { variable: "LIBSQLITE3", archive: "libsqlite3.a" },
}

export function mapPythonLibraries<T>(map: (library: PythonLibrary) => T) {
  return Object.fromEntries(PYTHON_LIBRARIES.map((library) => [library, map(library)])) as Readonly<
    Record<PythonLibrary, T>
  >
}

/** Where packages/static-libs installs the libraries for the current inputs, built or not. */
export function pythonLibraryPrefixes(
  target: WasiTarget,
  env: NodeJS.ProcessEnv = process.env,
): PythonLibraryPrefixes {
  const storeRoot = defaultStoreRoot(env)
  const options = { root: repositoryRoot, storeRoot, env }
  const keys = staticLibraryCacheKeys(PYTHON_LIBRARIES, target, options)
  return mapPythonLibraries((library) => {
    const key = keys.get(library)
    assert.ok(key, `packages/static-libs has no key for ${library}`)
    return resolve(storeEntryPath(storeRoot, target, library, key), STORE_LAYOUT.PREFIX)
  })
}

/** Builds the libraries the store does not hold yet, and returns their prefixes. */
export async function ensurePythonLibraries(
  target: WasiTarget,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PythonLibraryPrefixes> {
  await ensureStaticLibraries(PYTHON_LIBRARIES, target, { env })
  return pythonLibraryPrefixes(target, env)
}

/**
 * `<NAME>_CFLAGS` and `<NAME>_LIBS`, both set so CPython's configure never asks pkg-config. The
 * archive is named by path for the link; `-L` serves configure's own `-l<name>` function checks.
 */
export function pythonLibraryConfigureEnv(
  prefixes: PythonLibraryPrefixes,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    PYTHON_LIBRARIES.flatMap((library) => {
      const { variable, archive } = LINK[library]
      const prefix = prefixes[library]
      return [
        [`${variable}_CFLAGS`, `-I${prefix}/include`],
        [`${variable}_LIBS`, `-L${prefix}/lib ${prefix}/lib/${archive}`],
      ]
    }),
  )
}
