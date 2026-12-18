import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { writeCompiledSources } from "../../../tools/notices/compiled-sources.ts"
import { sourceCredits, verifyCredits } from "../scripts/credits.ts"
import { assertLibrarySourcesRecorded } from "../scripts/library-sources.ts"

let root: string

function write(path: string, text: string): void {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

beforeEach(() => {
  root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "library-sources-"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test("a build fails on an unlisted file or a generated file with an unrecorded notice", () => {
  write("source/one.c", "/* Copyright 2001 First */\n")
  const upstream = { name: "example", directory: root, recordCommand: "bun record example" }
  writeFileSync(join(root, "source/table.awk"), "# entries\n")
  const listed = { files: ["one.c"], inputs: ["table.awk"] }
  writeCompiledSources(upstream, join(root, "source"), { pin: "pin", ...listed })
  const known = { path: "known.h", text: "// Copyright 2001 First" }
  assertLibrarySourcesRecorded(upstream, { ...listed, generated: [known] })
  const unlisted = [{ files: ["two.c"] }, { inputs: ["two.awk"] }, { inputs: ["one.c"] }]
  for (const read of unlisted) {
    expect(() =>
      assertLibrarySourcesRecorded(upstream, { ...listed, ...read, generated: [] }),
    ).toThrow(/reads files its list lacks; run bun record example/)
  }
  const unknown = { path: "unknown.h", text: "// Copyright 2002 Second" }
  expect(() => assertLibrarySourcesRecorded(upstream, { ...listed, generated: [unknown] })).toThrow(
    /a notice its sources lack/,
  )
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
