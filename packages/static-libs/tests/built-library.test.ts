import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WASI_TARGETS } from "../../../tools/release-schema.ts"
import { STATIC_LIBRARY, type StaticLibrary } from "../../../tools/static-libraries.ts"
import { sha256Hex, storeEntryPath, writeStoreReceipt } from "../scripts/store.ts"
import { builtTestsDir } from "./built-library.ts"

const LIBRARY = STATIC_LIBRARY.OPENEXR
const TARGET = WASI_TARGETS.wasip1Threads
const PROGRAM = "tests/program.wasm"

let store: string
beforeEach(() => {
  store = mkdtempSync(join(tmpdir(), "built-library-"))
})
afterEach(() => rmSync(store, { recursive: true, force: true }))

function build(library: StaticLibrary, inputs: string): string {
  const key = sha256Hex(inputs)
  const entry = storeEntryPath(store, TARGET, library, key)
  mkdirSync(join(entry, "tests"), { recursive: true })
  writeFileSync(join(entry, PROGRAM), inputs)
  writeStoreReceipt(entry, { library, target: TARGET, key })
  return entry
}

const find = () => builtTestsDir(store, LIBRARY, TARGET)

describe("the build that another job handed over", () => {
  test("is found without its key", () => {
    build(STATIC_LIBRARY.IMATH, "one")
    const entry = build(LIBRARY, "one")
    expect(find()).toBe(join(entry, "tests"))
  })

  test("must be there", () => {
    expect(find).toThrow("must hold one build of openexr, and holds 0")
    build(STATIC_LIBRARY.IMATH, "one")
    expect(find).toThrow("must hold one build of openexr, and holds 0")
  })

  test("must be the only one", () => {
    build(LIBRARY, "one")
    build(LIBRARY, "two")
    expect(find).toThrow("must hold one build of openexr, and holds 2")
  })

  test("must have the content that its receipt lists", () => {
    writeFileSync(join(build(LIBRARY, "one"), PROGRAM), "two")
    expect(find).toThrow("content differs from its receipt")
  })

  test("must have a receipt of this library and key", () => {
    const other = build(STATIC_LIBRARY.IMATH, "one")
    renameSync(other, storeEntryPath(store, TARGET, LIBRARY, sha256Hex("one")))
    expect(find).toThrow("receipt library")
    rmSync(store, { recursive: true })
    renameSync(build(LIBRARY, "one"), storeEntryPath(store, TARGET, LIBRARY, sha256Hex("two")))
    expect(find).toThrow("receipt key")
  })
})
