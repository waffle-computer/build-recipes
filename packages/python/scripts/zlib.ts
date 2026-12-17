import assert from "node:assert/strict"
import { resolve } from "node:path"
import type { WasiTarget } from "@waffle-os/runtime/tooling"
import { staticLibraryCacheKeys } from "../../../tools/staged-cache/static-library-key.ts"
import { STATIC_LIBRARY } from "../../../tools/static-libraries.ts"
import { defaultStoreRoot, ensureStaticLibraries } from "../../static-libs/scripts/static-libs.ts"
import { STORE_LAYOUT, storeEntryPath } from "../../static-libs/scripts/store.ts"

const repositoryRoot = resolve(import.meta.dirname, "../../..")

/** Where packages/static-libs installs zlib for the current inputs, whether or not it is built. */
export function zlibPrefix(target: WasiTarget, env: NodeJS.ProcessEnv = process.env): string {
  const storeRoot = defaultStoreRoot(env)
  const library = STATIC_LIBRARY.ZLIB
  const key = staticLibraryCacheKeys([library], target, {
    root: repositoryRoot,
    storeRoot,
    env,
  }).get(library)
  assert.ok(key, "packages/static-libs has no key for zlib")
  return resolve(storeEntryPath(storeRoot, target, library, key), STORE_LAYOUT.PREFIX)
}

/** Builds zlib for the current inputs unless the store already holds it, and returns its prefix. */
export async function ensureZlib(
  target: WasiTarget,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  await ensureStaticLibraries([STATIC_LIBRARY.ZLIB], target, { env })
  return zlibPrefix(target, env)
}

/** Both set, so CPython's configure asks neither pkg-config nor the compiler's search path. */
export function zlibConfigureEnv(prefix: string) {
  return { ZLIB_CFLAGS: `-I${prefix}/include`, ZLIB_LIBS: `${prefix}/lib/libz.a` } as const
}
