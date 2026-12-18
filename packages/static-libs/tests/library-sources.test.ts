import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { writeCompiledSources } from "../../../tools/notices/compiled-sources.ts"
import { assertLibrarySourcesRecorded, librarySources } from "../scripts/library-sources.ts"

const NOTICE = "/* Copyright 2001 First */\n"
const COMPILE_RULES = `rule compile
  command = cp $in $out && echo "$out: $in ../source/one.h" > $out.d
  depfile = $out.d
  deps = gcc
rule archive
  command = cp $in $out
build one.o: compile ../source/one.c
build library.a: archive one.o
`
/** What CMake writes unless the project sets CMAKE_SUPPRESS_REGENERATION. */
const REGENERATION_RULES = `rule RERUN_CMAKE
  command = true
  generator = 1
build build.ninja: RERUN_CMAKE ../source/config.h.in ../source/CMakeLists.txt
`
let root: string

function write(path: string, text: string): string {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

/** The sources of a header-only library, or of one whose Ninja build is in the tree. */
function installedSources(targets: readonly string[] = []) {
  return librarySources({
    ninja: "ninja",
    buildDir: join(root, "build"),
    sourceDir: join(root, "source"),
    targets,
    includeDir: join(root, "include"),
  })
}

function compiledSources(ninjaFile: string) {
  for (const name of ["one.c", "one.h", "config.h.in", "CMakeLists.txt"])
    write(`source/${name}`, "")
  mkdirSync(join(root, "include"))
  write("build/build.ninja", ninjaFile)
  execFileSync("ninja", ["-C", join(root, "build"), "library.a"])
  return installedSources(["library.a"]).files
}

beforeEach(() => {
  root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "library-sources-"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe("static library sources", () => {
  test("an installed header is the upstream file it copies, or a generated one", () => {
    write("source/src/copied.h", NOTICE)
    write("source/src/changed.h", NOTICE)
    write("build/unused.h", NOTICE)
    write("include/lib/copied.h", NOTICE)
    write("include/lib/changed.h", "int configured;\n")
    expect(installedSources()).toEqual({ files: ["src/copied.h"], generated: [] })
  })

  test("identical headers with one name are told apart by their directories", () => {
    const paths = ["lib/a/check.h", "lib/b/check.h", "lib/c/check.h"]
    for (const path of paths) {
      write(`source/${path}`, NOTICE)
      write(`include/${path}`, NOTICE)
    }
    expect(installedSources().files).toEqual(paths)
  })

  test("an installed C++ header needs no extension", () => {
    write("source/Core", NOTICE)
    write("include/Core", NOTICE)
    const path = write("include/Version", NOTICE.replace("2001", "2002"))
    const generated = [{ path, text: "/* Copyright 2002 First */" }]
    expect(installedSources()).toEqual({ files: ["Core"], generated })
  })

  test("a compiled library lists what its compiler read and the templates CMake configured", () => {
    const files = compiledSources(COMPILE_RULES + REGENERATION_RULES)
    expect(files).toEqual(["config.h.in", "one.c", "one.h"])
  })

  test("a library whose project suppresses CMake's regeneration has no template list", () => {
    expect(compiledSources(COMPILE_RULES)).toEqual(["one.c", "one.h"])
  })

  test("a generated header's notice leads back to the file it was made from", () => {
    write("source/config.h.in", `${NOTICE}#define SIZE @SIZE@\n`)
    write("source/config.h.vms", "/* Copyright 2002 Second */\n")
    const path = write("include/config.h", `${NOTICE}#define SIZE 4\n`)
    const generated = [{ path, text: NOTICE.trim() }]
    expect(installedSources()).toEqual({ files: ["config.h.in"], generated })
  })

  test("a generated file whose comments cannot be read fails the build", () => {
    write("source/one.c", NOTICE)
    write("include/gen.ipp", NOTICE)
    expect(installedSources).toThrow(/No comment syntax is known for .*gen\.ipp/)
  })

  test("a build fails on an unlisted file or a generated file with an unrecorded notice", () => {
    write("source/one.c", NOTICE)
    const upstream = { name: "example", directory: root, recordCommand: "bun record example" }
    writeCompiledSources(upstream, join(root, "source"), { pin: "pin", files: ["one.c"] })
    const known = { path: "known.h", text: "// Copyright 2001 First" }
    assertLibrarySourcesRecorded(upstream, { files: ["one.c"], generated: [known] })
    expect(() =>
      assertLibrarySourcesRecorded(upstream, { files: ["one.c", "two.c"], generated: [] }),
    ).toThrow(/compiles files its list lacks; run bun record example/)
    const unknown = { path: "unknown.h", text: "// Copyright 2002 Second" }
    expect(() =>
      assertLibrarySourcesRecorded(upstream, { files: [], generated: [unknown] }),
    ).toThrow(/a notice its sources lack/)
  })
})
