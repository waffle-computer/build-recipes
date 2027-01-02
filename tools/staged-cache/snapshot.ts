import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { dirname, resolve, sep } from "node:path"
import { FAMILY } from "../release-schema.ts"
import { assertNoSymlinkPath } from "../runtime-bootstrap.ts"

export const stagedProgramFamilies = [
  FAMILY.AWK,
  FAMILY.BASH,
  FAMILY.BINUTILS,
  FAMILY.BTOP,
  FAMILY.DASH,
  FAMILY.DIFFUTILS,
  FAMILY.FASTFETCH,
  FAMILY.FILE,
  FAMILY.FINDUTILS,
  FAMILY.GIT_WASI,
  FAMILY.GREP,
  FAMILY.GZIP,
  FAMILY.HOSTCTL,
  FAMILY.INIT,
  FAMILY.JQ,
  FAMILY.LESS,
  FAMILY.LIBARCHIVE,
  FAMILY.MAKE,
  FAMILY.PATCH,
  FAMILY.PYTHON,
  FAMILY.RIPGREP,
  FAMILY.SED,
  FAMILY.SQLITE3,
  FAMILY.TAR,
  FAMILY.TREE,
  FAMILY.UTIL_LINUX,
  FAMILY.XAN,
  FAMILY.YQ,
] as const

export type StagedProgramFamily = (typeof stagedProgramFamilies)[number]

export function isStagedProgramFamily(value: string): value is StagedProgramFamily {
  return (stagedProgramFamilies as readonly string[]).includes(value)
}

export function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function isDisjointPath(first: string, second: string): boolean {
  const a = resolve(first)
  const b = resolve(second)
  return a !== b && !a.startsWith(b + sep) && !b.startsWith(a + sep)
}

export function assertRealDirectory(path: string, label: string): void {
  assertNoSymlinkPath(path)
  const stat = lstatSync(path)
  assert.ok(stat.isDirectory(), `${label} must be a real directory: ${path}`)
}

export function assertRegularFile(path: string, label: string): Buffer {
  assertNoSymlinkPath(path)
  const stat = lstatSync(path)
  assert.ok(stat.isFile(), `${label} must be a regular file: ${path}`)
  const bytes = readFileSync(path)
  assert.ok(bytes.length > 0, `${label} is empty: ${path}`)
  return bytes
}

export function assertExactRegularFiles(
  directory: string,
  expected: readonly string[],
  label: string,
): void {
  assertRealDirectory(directory, label)
  const actual = readdirSync(directory).toSorted()
  const sortedExpected = expected.toSorted()
  assert.deepEqual(actual, sortedExpected, `${label} inventory mismatch`)
  for (const entryName of actual) {
    assertRegularFile(resolve(directory, entryName), `${label} entry ${entryName}`)
  }
}

export function copyTreeFile(source: string, destination: string): void {
  mkdirSync(dirname(destination), { recursive: true })
  copyFileSync(source, destination)
}
