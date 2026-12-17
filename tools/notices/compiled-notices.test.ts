import { describe, expect, test } from "bun:test"
import { noticeComments } from "./compiled-notices.ts"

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
