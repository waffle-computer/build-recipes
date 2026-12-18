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
  /** Inputs of `build.ninja`, when it has a rule to regenerate it. */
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
function fakeNinja({ inputs, opened, configured }: FakeBuild): string {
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
  answer(
    "targets-all",
    configured ? ["liba.a: LINK", "build.ninja: RERUN_CMAKE"] : ["liba.a: LINK"],
  )
  if (configured) {
    const implicit = configured.map((path) => `    | ${path}`)
    const query = ["build.ninja:", "  input: RERUN_CMAKE"].concat(implicit, "  outputs:", "    all")
    answer("query-build.ninja", query)
  }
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

  test("needs no rule that regenerates the build file", () => {
    const inputs = { "liba.a": ["../source/a.c", "a.o"] }
    const opened = { "a.o": ["../source/a.h"] }
    const expected = ["a.c", "a.h"].map((path) => join(root, "source", path))
    expect(buildSources({ inputs, opened })).toEqual(expected)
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
      "No comment syntax is known",
    )
  })
})
