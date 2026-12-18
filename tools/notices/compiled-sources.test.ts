import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import {
  assertCompiledSourcesListed,
  compiledSourceNotices,
  familyUpstream,
  readTracedSources,
  RECORD_DIRECTORY_ENV,
  recordCompiledSources,
  verifyCompiledNotices,
  type CompiledUpstream,
} from "./compiled-sources.ts"
import type { CompileTrace } from "./compile-trace.ts"
import { parseLicenseFiles } from "./license-files.ts"
import { FAMILY } from "../release-schema.ts"
import { STATIC_LIBRARY, staticLibraryUpstream } from "../static-libraries.ts"

const REPOSITORY = resolve(import.meta.dirname, "../..")
const PIN = "pinned"
const BUILD = "<scratch>/build-*/tree"
const TRACED: CompileTrace = {
  directories: [BUILD, `${BUILD}/lib`],
  files: [`${BUILD}/gen123.h`, `${BUILD}/lib/one.c`, "<repository>/packages/example/guest.c"],
  headers: ["lib/one.h", "table.h"],
}
const LICENSES_CHANGED = /license files covering the compiled files of example/

let scratch = ""
let sourceRoot = ""
let upstream: CompiledUpstream

function writeSource(path: string, text: string): void {
  mkdirSync(dirname(join(sourceRoot, path)), { recursive: true })
  writeFileSync(join(sourceRoot, path), text)
}

function alsoReading(read: Partial<CompileTrace>): CompileTrace {
  return {
    directories: TRACED.directories.concat(read.directories ?? []),
    files: TRACED.files.concat(read.files ?? []),
    headers: TRACED.headers.concat(read.headers ?? []),
  }
}

const verify = () => verifyCompiledNotices(upstream, { pin: PIN, root: sourceRoot })

/** Change how the tracked list treats its license files. */
function listLicenses(licenses: Record<string, unknown>): void {
  const path = join(upstream.directory, "compiled-sources.json")
  const sources = readTracedSources(upstream)
  writeFileSync(path, JSON.stringify({ ...sources, licenses: parseLicenseFiles(licenses, path) }))
}

function record(): void {
  const recordDirectory = mkdtempSync(join(scratch, "record-"))
  verifyCompiledNotices({ ...upstream, recordDirectory }, { pin: PIN, root: sourceRoot })
  recordCompiledSources(upstream, recordDirectory, TRACED)
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "compiled-sources-"))
  sourceRoot = join(scratch, "upstream")
  upstream = {
    name: "example",
    directory: join(scratch, "package"),
    recordCommand: "bun record example",
  }
  mkdirSync(upstream.directory)
  writeSource("lib/one.c", "/* Copyright 2001 First */\n/* Copyright 2002 Second */\n")
  writeSource("lib/one.h", "/*\n * Copyright 2001 First\n */\n")
  writeSource("lib/unused.c", "/* Copyright 2003 Unused */\n")
  writeSource("COPYING", "Terms of the whole\n")
  writeSource("lib/LICENSE.txt", "Terms of lib\n")
  writeSource("docs/LICENSE", "Terms of the manual\n")
  record()
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

describe("compiled source notices", () => {
  test("records every notice of the compiled files, once each", () => {
    expect(readTracedSources(upstream)).toEqual({
      pin: PIN,
      roots: [BUILD],
      files: ["lib/one.c", "lib/one.h"],
      generated: [
        "<repository>/packages/example/guest.c",
        "<source>/gen#.h",
        "<working directory>/table.h",
      ],
      licenses: { included: ["COPYING", "lib/LICENSE.txt"], shipped: {}, excluded: {} },
    })
    expect(compiledSourceNotices(upstream)).toBe(
      "## example / COPYING\n\nTerms of the whole\n\n\n" +
        "## example / lib/LICENSE.txt\n\nTerms of lib\n\n\n" +
        "## example / lib/one.c and 1 more\n\n/* Copyright 2001 First */\n\n" +
        "The same notice also appears with:\n\nCopyright 2002 Second\n",
    )
  })

  test("accepts the source it was recorded from", () => {
    expect(verify).not.toThrow()
  })

  test("rejects a notice added to a file that already repeats its holder", () => {
    writeSource("lib/one.h", "/* Copyright 2001 First */\n/* Copyright 2001 First, 2004 */\n")
    expect(verify).toThrow(/notices in the compiled files of example changed/)
  })

  test("rejects another source version", () => {
    expect(() => verifyCompiledNotices(upstream, { pin: "bumped", root: sourceRoot })).toThrow(
      /compiled file list of example is from another source; run bun record example$/m,
    )
  })

  test("accepts the build it was recorded from", () => {
    expect(() => assertCompiledSourcesListed(upstream, TRACED)).not.toThrow()
  })

  test.each([
    ["an unlisted source file", { files: [`${BUILD}/lib/unused.c`] }],
    ["a listed name in another directory", { files: ["/scratch/vendor/lib/one.h"] }],
    ["a generated name in another directory", { files: ["/scratch/vendor/gen123.h"] }],
    ["a generated name elsewhere in the source", { files: [`${BUILD}/vendor/gen123.h`] }],
    ["an unlisted header", { headers: ["lib/unused.h"] }],
    ["a listed header below another directory", { headers: ["vendor/table.h"] }],
  ])("rejects a build that reads %s", (_name, read) => {
    expect(() => assertCompiledSourcesListed(upstream, alsoReading(read))).toThrow(
      /example compiles files its list lacks/,
    )
  })
})

describe("recording a family", () => {
  beforeEach(() => {
    process.env[RECORD_DIRECTORY_ENV] = mkdtempSync(join(scratch, "record-"))
  })
  afterEach(() => {
    delete process.env[RECORD_DIRECTORY_ENV]
  })

  test("still checks the libraries it links, and leaves its own snapshot alone", () => {
    const family = familyUpstream(FAMILY.TAR)
    verifyCompiledNotices(family, { pin: PIN, root: sourceRoot })
    expect(compiledSourceNotices(family)).toBe("")

    const library = staticLibraryUpstream(REPOSITORY, STATIC_LIBRARY.ZLIB)
    expect(compiledSourceNotices(library)).toContain("Jean-loup Gailly")
    const otherSource = { pin: "other", root: join(sourceRoot, "lib") }
    expect(() => verifyCompiledNotices(library, otherSource)).toThrow(
      /of zlib is from another source; run bun packages\/static-libs\/scripts\/cli.ts record zlib$/m,
    )
    const snapshot = process.env[RECORD_DIRECTORY_ENV] ?? ""
    expect(readFileSync(join(snapshot, "pin"), "utf8")).toBe(PIN)
    expect(existsSync(join(snapshot, "source/lib/one.c"))).toBe(true)
  })
})

describe("license files", () => {
  test.each([
    ["COPYING.LESSER", "a new one above the compiled files"],
    ["lib/LGPL-2.1", "a new one beside them"],
  ])("rejects an unlisted %s, %s", (path) => {
    writeSource(path, "More terms\n")
    expect(verify).toThrow(LICENSES_CHANGED)
  })

  test("rejects a listed one that is gone, and a changed text", () => {
    writeSource("lib/LICENSE.txt", "Other terms\n")
    expect(verify).toThrow(/notices in the compiled files of example changed/)
    rmSync(join(sourceRoot, "lib/LICENSE.txt"))
    expect(verify).toThrow(LICENSES_CHANGED)
  })

  test("takes a shipped copy only while it is identical", () => {
    const copy = join(upstream.directory, "LICENSE.example")
    writeFileSync(copy, "Terms of the whole\n")
    listLicenses({
      included: ["lib/LICENSE.txt"],
      shipped: { COPYING: "LICENSE.example" },
      excluded: {},
    })
    record()
    expect(verify).not.toThrow()
    expect(compiledSourceNotices(upstream)).not.toContain("Terms of the whole")
    writeFileSync(copy, "Terms of something else\n")
    expect(verify).toThrow(/LICENSE.example is not the COPYING of example/)
  })

  test("keeps the reason a file is left out", () => {
    const excluded = { "lib/LICENSE.txt": "Covers the tests only" }
    listLicenses({ included: ["COPYING"], shipped: {}, excluded })
    record()
    expect(readTracedSources(upstream).licenses).toEqual({
      included: ["COPYING"],
      shipped: {},
      excluded,
    })
    expect(compiledSourceNotices(upstream)).not.toContain("Terms of lib")
  })
})
