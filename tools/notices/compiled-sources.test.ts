import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import {
  assertCompiledSourcesListed,
  compileTraceEnvironment,
  compiledSourceNotices,
  readCompiledSources,
  RECORD_DIRECTORY_ENV,
  recordCompiledSources,
  tracedSources,
  verifyCompiledNotices,
  type CompiledUpstream,
} from "./compiled-sources.ts"

const PIN = "pinned"
const TRACED = ["/scratch/build/lib/one.c", "./lib/one.h", "/scratch/build/gen123.h"]

let scratch = ""
let sourceRoot = ""
let upstream: CompiledUpstream

function writeSource(path: string, text: string): void {
  mkdirSync(dirname(join(sourceRoot, path)), { recursive: true })
  writeFileSync(join(sourceRoot, path), text)
}

function record(): void {
  const recordDirectory = mkdtempSync(join(scratch, "record-"))
  process.env[RECORD_DIRECTORY_ENV] = recordDirectory
  try {
    verifyCompiledNotices(upstream, { pin: PIN, root: sourceRoot })
  } finally {
    delete process.env[RECORD_DIRECTORY_ENV]
  }
  recordCompiledSources(upstream, recordDirectory, TRACED)
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "compiled-sources-"))
  sourceRoot = join(scratch, "upstream")
  upstream = { name: "example", directory: join(scratch, "package") }
  mkdirSync(upstream.directory)
  writeSource("lib/one.c", "/* Copyright 2001 First */\n/* Copyright 2002 Second */\n")
  writeSource("lib/one.h", "/*\n * Copyright 2001 First\n */\n")
  writeSource("lib/unused.c", "/* Copyright 2003 Unused */\n")
  record()
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

describe("compiled source notices", () => {
  test("records every notice of the compiled files, once each", () => {
    expect(readCompiledSources(upstream)).toEqual({
      pin: PIN,
      files: ["lib/one.c", "lib/one.h"],
      generated: ["gen#.h"],
    })
    expect(compiledSourceNotices(upstream)).toBe(
      "## example / lib/one.c and 1 more\n\n/* Copyright 2001 First */\n\n" +
        "The same notice also appears with:\n\nCopyright 2002 Second\n",
    )
  })

  test("accepts the source it was recorded from", () => {
    expect(() => verifyCompiledNotices(upstream, { pin: PIN, root: sourceRoot })).not.toThrow()
  })

  test("rejects a notice added to a file that already repeats its holder", () => {
    writeSource("lib/one.h", "/* Copyright 2001 First */\n/* Copyright 2001 First, 2004 */\n")
    expect(() => verifyCompiledNotices(upstream, { pin: PIN, root: sourceRoot })).toThrow(
      /notices in the compiled files of example changed/,
    )
  })

  test("rejects another source version", () => {
    expect(() => verifyCompiledNotices(upstream, { pin: "bumped", root: sourceRoot })).toThrow(
      /compiled file list of example is from another source/,
    )
  })

  test("rejects a build that compiles an unlisted file", () => {
    expect(() => assertCompiledSourcesListed(upstream, TRACED)).not.toThrow()
    expect(() =>
      assertCompiledSourcesListed(upstream, TRACED.concat("/scratch/build/lib/unused.c")),
    ).toThrow(/example compiles files its list lacks/)
  })
})

describe("compile trace", () => {
  test("lists compiled files and headers outside the toolchain and configure probes", () => {
    const trace = mkdtempSync(join(scratch, "trace-"))
    compileTraceEnvironment(trace)
    for (const file of ["../lib/one.c", "conftest.c", "-"]) {
      const fragment = `{ "directory": "/scratch/build", "file": "${file}", "arguments": ["-DX=\\x27"]},`
      writeFileSync(join(trace, "compiles", `${basename(file)}.json`), `${fragment}\n`)
    }
    writeFileSync(join(trace, "headers.log"), "./one.h\n/sdk/include/stdio.h\n")
    expect(tracedSources(trace, ["/sdk"])).toEqual(["/scratch/lib/one.c", "one.h"])
  })

  test("rejects a build that never ran the traced compiler", () => {
    expect(() => tracedSources(scratch, [])).toThrow(/did not run the traced compiler/)
  })
})
