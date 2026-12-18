import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { ninjaBuildSources } from "./ninja-sources.ts"

interface FakeBuild {
  /** Inputs of each output, as `ninja -t inputs` lists them. */
  readonly inputs: Readonly<Record<string, readonly string[]>>
  /** Files a compiler opened for each object. */
  readonly opened: Readonly<Record<string, readonly string[]>>
  /** Inputs of `build.ninja`. */
  readonly configured?: readonly string[]
}

let root = ""

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ninja-sources-"))
  mkdirSync(join(root, "build"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function writeSource(path: string, text: string): string {
  const file = join(root, "source", path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

/** A `ninja` that answers each tool from a file, called as `ninja -C <dir> -t <tool> [name]`. */
function fakeNinja({ inputs, opened, configured = ["CMakeLists.txt"] }: FakeBuild): string {
  const answer = (name: string, lines: readonly string[]) =>
    writeFileSync(join(root, name), lines.map((line) => `${line}\n`).join(""))
  for (const [output, paths] of Object.entries(inputs)) answer(`inputs-${output}`, paths)
  const deps = Object.entries(opened).flatMap(([object, paths]) =>
    [`${object}: #deps ${paths.length}, deps mtime 1 (VALID)`].concat(
      paths.map((path) => `    ${path}`),
      "",
    ),
  )
  answer("deps-", deps)
  const implicit = configured.map((path) => `    | ${path}`)
  const query = ["build.ninja:", "  input: RERUN_CMAKE"].concat(implicit, "  outputs:", "    all")
  answer("query-build.ninja", query)
  const ninja = join(root, "ninja")
  writeFileSync(ninja, `#!/bin/sh\ncat "${root}/$4-$5"\n`)
  chmodSync(ninja, 0o755)
  return ninja
}

function buildSources(build: FakeBuild): string[] {
  return ninjaBuildSources({
    ninja: fakeNinja(build),
    buildDir: join(root, "build"),
    sourceDir: join(root, "source"),
    outputs: Object.keys(build.inputs),
  }).toSorted()
}

describe("Ninja build sources", () => {
  test("joins readable inputs with the headers of objects that belong to the outputs", () => {
    const configured = ["config.h.in", "options.h.cmake", "CMakeLists.txt", "lib.pc.in"]
    const sources = buildSources({
      inputs: { "liba.a": ["../source/a.c", "a.o"] },
      opened: { "a.o": ["../source/a.h"], "host-tool.o": ["../source/host.h"] },
      configured: configured.map((path) => writeSource(path, "# Copyright 2001 Holder\n")),
    })
    const expected = ["a.c", "a.h", "config.h.in", "options.h.cmake"]
    expect(sources).toEqual(expected.map((path) => join(root, "source", path)))
  })

  test("fails when one of several outputs has no recorded files", () => {
    const inputs = { "liba.a": ["a.o"], "libb.a": ["b.o"] }
    const opened = { "a.o": ["../source/a.c"] }
    expect(() => buildSources({ inputs, opened })).toThrow("no compiled files for libb.a")
  })

  test("fails on an input with a notice in a file type it cannot read", () => {
    const names = writeSource("names.txt", "glAccum\n")
    const table = writeSource("table.tbl", "; Copyright 2001 Holder\n")
    const opened = { "a.o": ["../source/a.c"] }
    expect(() => buildSources({ inputs: { "liba.a": ["a.o", names] }, opened })).not.toThrow()
    expect(() => buildSources({ inputs: { "liba.a": ["a.o", table] }, opened })).toThrow(
      "No notice can be read",
    )
  })

  test("fails on a grammar whose notice is under an unknown key", () => {
    const opened = { "a.o": ["../source/a.c"] }
    const read = writeSource("read.json", '{ "_comment": ["Copyright 2001 Holder"] }')
    const missed = writeSource("missed.json", '{ "about": "Copyright 2001 Holder" }')
    expect(buildSources({ inputs: { "liba.a": ["a.o", read] }, opened })).toContain(read)
    expect(() => buildSources({ inputs: { "liba.a": ["a.o", missed] }, opened })).toThrow(
      "No notice can be read",
    )
  })

  test("fails when Ninja lists no inputs of the build file", () => {
    const build = { inputs: { "liba.a": ["a.o"] }, opened: { "a.o": ["../source/a.c"] } }
    expect(() => buildSources({ ...build, configured: [] })).toThrow("no inputs of build.ninja")
  })
})
