import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type { StaticLibrary, StaticLibraryTarget } from "../../../tools/static-libraries.ts"
import {
  STORE_LAYOUT,
  STORE_RECEIPT,
  storeEntryPath,
  verifyStoreEntry,
  type StoreReceipt,
} from "../scripts/store.ts"

/**
 * Names a store that another job built and handed over. The tests then run its programs. They
 * build nothing, and don't compute a key: this machine's CMake or Ninja may differ from the
 * builder's, and its key would then name another build.
 */
export const BUILT_STORE = "STATIC_LIBS_BUILT_STORE"

/** The test programs of the one build of `library` in a store, checked against its receipt. */
export function builtTestsDir(
  storeRoot: string,
  library: StaticLibrary,
  target: StaticLibraryTarget,
): string {
  const folder = resolve(storeRoot, target)
  const names = existsSync(folder) ? readdirSync(folder) : []
  const entries = names.filter((name) => name.replace(/-[0-9a-f]{32}$/, "") === library)
  const [name] = entries
  assert.ok(
    name !== undefined && entries.length === 1,
    `${folder} must hold one build of ${library}, and holds ${entries.length}`,
  )
  const entry = join(folder, name)
  const { key } = JSON.parse(readFileSync(join(entry, STORE_RECEIPT), "utf8")) as StoreReceipt
  const receipt = verifyStoreEntry(entry, key)
  assert.equal(receipt.library, library, `${entry} receipt library`)
  assert.equal(receipt.target, target, `${entry} receipt target`)
  assert.equal(entry, storeEntryPath(storeRoot, target, library, key), `${entry} receipt key`)
  return join(entry, STORE_LAYOUT.TESTS)
}
