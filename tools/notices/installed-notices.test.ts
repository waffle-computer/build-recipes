import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  builtLibraryNotices,
  installLibraryNotices,
  libraryNoticesPath,
  pinnedLicenseSections,
} from "./installed-notices.ts"
import { ninjaBuildSources } from "./ninja-sources.ts"

let scratch = ""

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "installed-notices-"))
})

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function writeTree(name: string, files: Readonly<Record<string, string>>): string {
  const root = join(scratch, name)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

describe("built library notices", () => {
  test("ignores files outside the library, such as toolchain headers", () => {
    const root = writeTree("library", { "a.c": "/* Copyright 2001 Holder */" })
    const toolchain = writeTree("toolchain", { "stdio.h": "/* Copyright 2002 Toolchain */" })
    const files = [join(root, "a.c"), join(toolchain, "stdio.h")]
    const sections = builtLibraryNotices({ name: "lib", license: "MIT", roots: [root], files })
    expect(sections).toHaveLength(1)
  })

  test("rejects a file whose license the lock does not declare", () => {
    const root = writeTree("undeclared", {
      "a.c": "/* SPDX-License-Identifier: Apache-2.0 OR MIT */",
      "b.c": "/* SPDX-License-Identifier: BSD-3-Clause */",
      "c.c": "/* SPDX-License-Identifier: GPL-2.0-only */",
    })
    const collect = (path: string) =>
      builtLibraryNotices({
        name: "lib",
        license: "MIT",
        roots: [root],
        files: [join(root, path)],
      })
    expect(() => collect("a.c")).not.toThrow()
    expect(() => collect("b.c")).toThrow("lib / b.c is BSD-3-Clause")
    expect(() => collect("c.c")).toThrow("no permitted SPDX branch")
  })

  test("refuses a compiled file whose comments it cannot read", () => {
    const root = writeTree("unreadable", { "a.tbl": "/* Copyright 2001 Holder */" })
    const files = [join(root, "a.tbl")]
    expect(() =>
      builtLibraryNotices({ name: "lib", license: "MIT", roots: [root], files }),
    ).toThrow("No comment syntax is known for a.tbl")
  })
})

test("license files must be the pinned ones", () => {
  const root = writeTree("licensed", { COPYING: "Terms" })
  const sha256 = createHash("sha256").update("Terms").digest("hex")
  expect(pinnedLicenseSections("lib", root, [{ path: "COPYING", sha256 }])).toEqual([
    { heading: "lib / COPYING", body: "Terms" },
  ])
  expect(() => pinnedLicenseSections("lib", root, [{ path: "COPYING", sha256: "0" }])).toThrow(
    "License text of lib changed",
  )
})

describe("Ninja build sources", () => {
  test("joins readable graph inputs with the headers of objects that belong to the output", () => {
    const ninja = join(scratch, "ninja-stub")
    const script = [
      "#!/bin/sh",
      'if [ "$5" = build.ninja ]; then printf "../src/config.h.in\\n../src/CMakeLists.txt\\n"; exit; fi',
      'if [ "$4" = inputs ]; then printf "../src/a.c\\na.o\\n"; exit; fi',
      'printf "a.o: #deps 1, deps mtime 1 (VALID)\\n    ../src/a.h\\n\\n"',
      'printf "host-tool.o: #deps 1, deps mtime 1 (VALID)\\n    ../src/host.h\\n"',
    ]
    writeFileSync(ninja, `${script.join("\n")}\n`)
    chmodSync(ninja, 0o755)
    expect(ninjaBuildSources(ninja, "/build", ["liba.a"]).toSorted()).toEqual([
      "/src/a.c",
      "/src/a.h",
      "/src/config.h.in",
    ])
  })
})

test("installs the notices under the library's share/licenses directory", () => {
  installLibraryNotices(scratch, "lib", [{ heading: "lib / LICENSE", body: "Terms" }])
  const path = libraryNoticesPath(scratch, "lib")
  expect(path).toBe(join(scratch, "share/licenses/lib/NOTICES.txt"))
  expect(readFileSync(path, "utf8")).toBe("## lib / LICENSE\n\nTerms\n")
  expect(() => installLibraryNotices(scratch, "empty", [])).toThrow("no notices")
})
