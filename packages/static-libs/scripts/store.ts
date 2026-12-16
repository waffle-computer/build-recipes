import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join, relative, resolve } from "node:path"
import type { StaticLibrary, StaticLibraryTarget } from "../../../tools/static-libraries.ts"

export const STORE_RECEIPT = "receipt.json"
const STORE_SCHEMA = "waffle-static-library/1"
const KEY_PREFIX_LENGTH = 32
const RENAME_RACE_CODES: ReadonlySet<string> = new Set(["ENOTEMPTY", "EEXIST"])

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export const STORE_LAYOUT = {
  PREFIX: "prefix",
  TESTS: "tests",
} as const

export interface StoreFile {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

export interface StoreReceipt {
  readonly schema: typeof STORE_SCHEMA
  readonly library: StaticLibrary
  readonly target: StaticLibraryTarget
  readonly key: string
  readonly files: readonly StoreFile[]
}

export function storeEntryPath(
  storeRoot: string,
  target: StaticLibraryTarget,
  library: StaticLibrary,
  key: string,
): string {
  return resolve(storeRoot, target, `${library}-${key.slice(0, KEY_PREFIX_LENGTH)}`)
}

function listFiles(directory: string, base = directory): string[] {
  return readdirSync(directory)
    .toSorted()
    .flatMap((name) => {
      const path = join(directory, name)
      return lstatSync(path).isDirectory() ? listFiles(path, base) : [relative(base, path)]
    })
}

function describeFile(entry: string, path: string): StoreFile {
  const full = join(entry, path)
  const stat = lstatSync(full)
  if (stat.isSymbolicLink()) return { path, bytes: 0, sha256: sha256Hex(`->${readlinkSync(full)}`) }
  const bytes = readFileSync(full)
  return { path, bytes: bytes.length, sha256: sha256Hex(bytes) }
}

function inventory(entry: string): StoreFile[] {
  return listFiles(entry)
    .filter((path) => path !== STORE_RECEIPT)
    .map((path) => describeFile(entry, path))
}

export function writeStoreReceipt(
  entry: string,
  identity: Omit<StoreReceipt, "schema" | "files">,
): StoreReceipt {
  const receipt: StoreReceipt = { schema: STORE_SCHEMA, ...identity, files: inventory(entry) }
  writeFileSync(join(entry, STORE_RECEIPT), `${JSON.stringify(receipt, null, 2)}\n`)
  return receipt
}

/** Re-hash an entry against its receipt: a cache restore is trusted only by content. */
export function verifyStoreEntry(entry: string, key: string): StoreReceipt {
  const receipt = JSON.parse(readFileSync(join(entry, STORE_RECEIPT), "utf8")) as StoreReceipt
  assert.equal(receipt.schema, STORE_SCHEMA, `${entry} receipt schema`)
  assert.equal(receipt.key, key, `${entry} was built from different inputs`)
  assert.deepEqual(inventory(entry), receipt.files, `${entry} content differs from its receipt`)
  return receipt
}

/**
 * Publish a staged directory with one rename. A concurrent builder may have published the
 * same exact-input entry first; then the staged copy is dropped and the winner verified.
 */
export function publishDirectory(stage: string, final: string, verify: () => void): void {
  try {
    renameSync(stage, final)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === undefined || !RENAME_RACE_CODES.has(code)) throw error
    rmSync(stage, { recursive: true, force: true })
  }
  verify()
}
