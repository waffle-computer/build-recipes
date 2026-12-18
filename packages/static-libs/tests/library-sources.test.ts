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
  writeCompiledSources(upstream, join(root, "source"), { pin: "pin", files: ["one.c"] })
  const known = { path: "known.h", text: "// Copyright 2001 First" }
  assertLibrarySourcesRecorded(upstream, { files: ["one.c"], generated: [known] })
  expect(() =>
    assertLibrarySourcesRecorded(upstream, { files: ["one.c", "two.c"], generated: [] }),
  ).toThrow(/compiles files its list lacks; run bun record example/)
  const unknown = { path: "unknown.h", text: "// Copyright 2002 Second" }
  expect(() => assertLibrarySourcesRecorded(upstream, { files: [], generated: [unknown] })).toThrow(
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
