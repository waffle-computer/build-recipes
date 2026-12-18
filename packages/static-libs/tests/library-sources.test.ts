import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { writeCompiledSources } from "../../../tools/notices/compiled-sources.ts"
import { sourceCredits, verifyCredits } from "../scripts/credits.ts"
import { assertLibrarySourcesRecorded, librarySources } from "../scripts/library-sources.ts"

const NOTICE = "/* Copyright 2001 First */\n"
let root: string

function write(path: string, text: string): string {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

/** What a header-only library installs, since a fake tree has no Ninja build. */
function installedSources() {
  return librarySources({
    ninja: "ninja",
    buildDir: join(root, "build"),
    sourceDir: join(root, "source"),
    targets: [],
    includeDir: join(root, "include"),
  })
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

describe("static library credits", () => {
  const CREDIT = "adapted from the work of First at https://example.com/first"

  test("a credit spans comment lines and ends with its sentence", () => {
    write(
      "source/one.c",
      `/*
** The (current) algorithm is adapted from the work of First at
** https://example.com/first
*/
/* These are lifted from another project (http://example.com). They are small. */
const char *text = "ported from a string";
/* The value is taken from register 2. */
`,
    )
    expect(sourceCredits(join(root, "source"), ["one.c"])).toEqual([
      CREDIT,
      "lifted from another project (http://example.com)",
    ])
  })

  test.each([
    "a port of the Go version",
    "ported to C from the Go version",
    "based on code from Example",
    "based on the code by First",
    "derived from https://example.com/first",
    "a translation of the code at https://example.com/first",
    "copied from First (see https://example.com/first)",
  ])("finds the credit in: %s", (credit) => {
    write("source/one.c", `/* This is ${credit}. It is small. */\n`)
    expect(sourceCredits(join(root, "source"), ["one.c"])).toEqual([credit.replace(/^a /, "")])
  })

  test.each([
    "The mask is derived from the first flag.",
    "N bytes are copied from the buffer.",
    "Case 2 is a translation of case 1.",
    "The limit is based on the page size.",
    "The value is taken from an index. See https://example.com/forum.",
  ])("finds no credit in: %s", (comment) => {
    write("source/one.c", `/* ${comment} */\n`)
    expect(sourceCredits(join(root, "source"), ["one.c"])).toEqual([])
  })

  test("a build fails when the source gains or loses a credit", () => {
    write("source/one.c", `/* ${CREDIT}. */\n`)
    write("source/two.c", "// Ported from Second.\n")
    const source = (files: readonly string[]) => ({ root: join(root, "source"), files })
    const listed = { [CREDIT]: "Covered by first/LICENSE." }
    verifyCredits("example", listed, source(["one.c"]))
    const complaint = /example credits other code than its lock lists/
    expect(() => verifyCredits("example", listed, source(["one.c", "two.c"]))).toThrow(complaint)
    expect(() => verifyCredits("example", listed, source([]))).toThrow(complaint)
  })
})
