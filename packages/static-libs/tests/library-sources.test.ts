import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeCompiledSources } from "../../../tools/notices/compiled-sources.ts"
import { assertLibrarySourcesRecorded } from "../scripts/library-sources.ts"

let root: string

beforeEach(() => {
  root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "library-sources-"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test("a build fails on an unlisted file or a generated file with an unrecorded notice", () => {
  mkdirSync(join(root, "source"))
  writeFileSync(join(root, "source/one.c"), "/* Copyright 2001 First */\n")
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
