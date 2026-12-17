import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { distinctNoticeSections, noticeComments } from "./compiled-notices.ts"

test("a file's notices share one section", () => {
  const root = mkdtempSync(join(tmpdir(), "notice-sections-"))
  try {
    const first = "/* Copyright 2001 First\n   First terms */"
    const second = "/* Copyright 2002 Second\n   Second terms */"
    writeFileSync(join(root, "one.c"), `${first}\nint x;\n${second}\n`)
    expect(distinctNoticeSections("example", root, ["one.c"])).toEqual([
      { heading: "example / one.c", body: `${first}\n\n${second}` },
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

describe("notice comments", () => {
  test("takes every license comment of a C file and no other", () => {
    const source = [
      "/* Copyright (c) 2001 First */",
      "/* Adds two numbers. */",
      'const char *text = "/* Copyright (c) 2002 Quoted */";',
      "// SPDX-License-Identifier: MIT",
      "// Copyright 2003 Second",
      "int add(int a, int b);",
      "\t/* Permission is hereby granted, free of charge */",
    ].join("\n")
    expect(noticeComments("add.c", source)).toEqual([
      "/* Copyright (c) 2001 First */",
      "// SPDX-License-Identifier: MIT\n// Copyright 2003 Second",
      "/* Permission is hereby granted, free of charge */",
    ])
  })

  test("leaves out a header that only points at the license file", () => {
    const pointer = "// For the full copyright and license information, please view the LICENSE\n"
    expect(noticeComments("cut.rs", pointer)).toEqual([])
    expect(noticeComments("cut.rs", `${pointer}// Copyright 2016 Someone\n`)).toHaveLength(1)
  })

  test("refuses a file whose comments it cannot read", () => {
    expect(() => noticeComments("table.xyz", "Copyright")).toThrow(/No comment syntax is known/)
  })
})
