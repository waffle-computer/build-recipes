import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { writeCompiledSources } from "../../../tools/notices/compiled-sources.ts"
import { assertLibrarySourcesRecorded, librarySources } from "../scripts/library-sources.ts"

const NOTICE = "/* Copyright 2001 First */\n"
let root: string

function write(path: string, text: string): string {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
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
    const changed = write("include/lib/changed.h", "int configured;\n")
    const sources = librarySources({
      ninja: "ninja",
      buildDir: join(root, "build"),
      sourceDir: join(root, "source"),
      targets: [],
      includeDir: join(root, "include"),
    })
    expect(sources).toEqual({ files: ["src/copied.h"], generated: [changed] })
  })

  test("a build fails on an unlisted file or a generated file with an unrecorded notice", () => {
    write("source/one.c", NOTICE)
    const upstream = { name: "example", directory: root }
    writeCompiledSources(upstream, join(root, "source"), { pin: "pin", files: ["one.c"] })
    const known = write("build/known.h", "// Copyright 2001 First\n")
    assertLibrarySourcesRecorded(upstream, { files: ["one.c"], generated: [known] })
    expect(() =>
      assertLibrarySourcesRecorded(upstream, { files: ["one.c", "two.c"], generated: [] }),
    ).toThrow(/compiles files its list lacks/)
    const unknown = write("build/unknown.h", "// Copyright 2002 Second\n")
    expect(() =>
      assertLibrarySourcesRecorded(upstream, { files: [], generated: [unknown] }),
    ).toThrow(/a notice its sources lack/)
  })
})
