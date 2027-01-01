import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import {
  assertCompiledSourcesListed,
  compiledSourceNotices,
  compiledSourcesPath,
  familyUpstream,
  readTracedSources,
  RECORD_DIRECTORY_ENV,
  recordCompiledSources,
  verifyCompiledNotices,
  type CompiledUpstream,
  type TracedSources,
} from "./compiled-sources.ts"
import type { CompileTrace } from "./compile-trace.ts"
import type { GeneratedFiles } from "./generated-files.ts"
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
const GENERATED: GeneratedFiles = {
  from: { "<source>/gen#.h": ["gen.awk"], "<working directory>/table.h": ["lib/table.h.in"] },
  written: { "<repository>/packages/example/guest.c": "Part of this repository" },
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

/** Edit the tracked list, as a person does after recording. */
function edit(changes: Partial<TracedSources>): void {
  const path = compiledSourcesPath(upstream)
  writeFileSync(path, JSON.stringify({ ...readList(), ...changes }))
}

function readList(): TracedSources {
  return JSON.parse(readFileSync(compiledSourcesPath(upstream), "utf8"))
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
  writeSource("gen.awk", "# Copyright 2004 Generator\n")
  writeSource("lib/table.h.in", "/* Copyright 2001 First */\n")
  record()
  edit({ generated: GENERATED })
  record()
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

describe("compiled source notices", () => {
  test("records every notice of the compiled files, once each", () => {
    expect(readTracedSources(upstream)).toEqual({
      pin: PIN,
      roots: [BUILD],
      files: ["lib/one.c", "lib/one.h"],
      generated: GENERATED,
      licenses: { included: ["COPYING", "lib/LICENSE.txt"], shipped: {}, excluded: {} },
    })
    expect(compiledSourceNotices(upstream)).toBe(
      "## example / COPYING\n\nTerms of the whole\n\n\n" +
        "## example / lib/LICENSE.txt\n\nTerms of lib\n\n\n" +
        "## example / gen.awk and 3 more\n\n# Copyright 2004 Generator\n\n" +
        "The same notice also appears with:\n\nCopyright 2001 First\nCopyright 2002 Second\n",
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

describe("generated files", () => {
  test("needs an origin for each one, and finds an obvious template", () => {
    rmSync(compiledSourcesPath(upstream))
    record()
    expect(readList().generated).toEqual({
      from: {
        "<repository>/packages/example/guest.c": [],
        "<source>/gen#.h": [],
        "<working directory>/table.h": ["lib/table.h.in"],
      },
      written: {},
    })
    expect(verify).toThrow(/guest\.c needs the upstream files it is made from/)
  })

  test("rejects a notice added to a template, and a license file beside it", () => {
    writeSource("gen.awk", "# Copyright 2004 Generator\n# Copyright 2005 Someone\n")
    expect(verify).toThrow(/notices in the compiled files of example changed/)
    edit({ generated: { ...GENERATED, from: { "<source>/gen#.h": ["docs/table.def"] } } })
    writeSource("docs/table.def", "int table;\n")
    expect(verify).toThrow(LICENSES_CHANGED)
  })
})

describe("data that the package ships beside the program", () => {
  beforeEach(() => {
    writeSource("data/table", "# Copyright 2005 Table\n0 string A\n")
    writeSource("data/more/plain", "0 string B\n")
    writeSource("extra", "# Copyright 2006 Extra\n")
    upstream = { ...upstream, data: ["data", "extra"] }
  })

  test("needs its notices, and keeps them when the list is recorded again", () => {
    expect(verify).toThrow(/notices in the compiled files of example changed/)
    record()
    const notices = compiledSourceNotices(upstream)
    expect(notices).toContain("Copyright 2005 Table")
    expect(notices).toContain("Copyright 2006 Extra")
    record()
    expect(compiledSourceNotices(upstream)).toBe(notices)
    expect(verify).not.toThrow()
    expect(readTracedSources(upstream).files).toEqual(["lib/one.c", "lib/one.h"])
  })

  test("rejects a notice in a file that is new in its folder", () => {
    record()
    writeSource("data/more/new", "# Copyright 2007 New\n")
    expect(verify).toThrow(/notices in the compiled files of example changed/)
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

  test("rejects an unlisted symbolic link to one", () => {
    symlinkSync("../docs/LICENSE", join(sourceRoot, "lib/COPYING"))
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
    const shipped = { COPYING: "LICENSE.example" }
    edit({ licenses: { included: ["lib/LICENSE.txt"], shipped, excluded: {} } })
    record()
    expect(verify).not.toThrow()
    expect(compiledSourceNotices(upstream)).not.toContain("Terms of the whole")
    writeFileSync(copy, "Terms of something else\n")
    expect(verify).toThrow(/LICENSE.example is not the COPYING of example/)
  })

  test("keeps the reason a file is left out", () => {
    const excluded = { "lib/LICENSE.txt": "Covers the tests only" }
    edit({ licenses: { included: ["COPYING"], shipped: {}, excluded } })
    record()
    expect(readTracedSources(upstream).licenses).toEqual({
      included: ["COPYING"],
      shipped: {},
      excluded,
    })
    expect(compiledSourceNotices(upstream)).not.toContain("Terms of lib")
  })
})
