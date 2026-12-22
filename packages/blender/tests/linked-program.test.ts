import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CLEAN_PROGRAM_TEXT,
  moduleWithData,
  SHORT_BUILD_ROOTS,
} from "../../../tools/offline/build-paths-fixture.ts"
import { readLinkedProgram } from "../scripts/install.ts"

const scratch = mkdtempSync(join(tmpdir(), "waffle-blender-linked-"))
const program = join(scratch, "blender.wasm")
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

test("a linked Blender that names a file of the build machine is refused", () => {
  writeFileSync(program, `${CLEAN_PROGRAM_TEXT}\0${import.meta.filename}\0`)
  expect(() => readLinkedProgram(program)).toThrow(import.meta.filename)
  for (const home of SHORT_BUILD_ROOTS) {
    const source = join(home, "registry/src/clap/src/lib.rs")
    writeFileSync(program, `${CLEAN_PROGRAM_TEXT}\0${source}\0`)
    expect(() => readLinkedProgram(program, { CARGO_HOME: home })).toThrow(source)
  }
})

test("a linked Blender is refused whatever byte comes before the path", () => {
  for (const home of SHORT_BUILD_ROOTS) {
    // The length byte of a 64-byte string is "@".
    const source = `${home}/registry/src/`.padEnd(64, "x")
    for (const text of [source, `unwrap${source}`]) {
      const linked = moduleWithData(text)
      expect(WebAssembly.validate(linked)).toBe(true)
      writeFileSync(program, linked)
      expect(() => readLinkedProgram(program, { CARGO_HOME: home })).toThrow(source)
    }
  }
})

test("a linked Blender with guest paths and mapped names passes", () => {
  writeFileSync(program, `${CLEAN_PROGRAM_TEXT}\0`)
  for (const home of SHORT_BUILD_ROOTS) {
    const linked = readLinkedProgram(program, { CARGO_HOME: home })
    expect(linked.toString()).toStartWith(CLEAN_PROGRAM_TEXT)
  }
})
