import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { distinctNoticeSections, isLicenseFile, noticeComments } from "./compiled-notices.ts";

test("a file's notices share one section", () => {
  const root = mkdtempSync(join(tmpdir(), "notice-sections-"));
  try {
    const first = "/* Copyright 2001 First\n   First terms */";
    const second = "/* Copyright 2002 Second\n   Second terms */";
    writeFileSync(join(root, "one.c"), `${first}\nint x;\n${second}\n`);
    expect(distinctNoticeSections("example", root, ["one.c"])).toEqual([
      { heading: "example / one.c", body: `${first}\n\n${second}` },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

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
    ].join("\n");
    expect(noticeComments("add.c", source)).toEqual([
      "/* Copyright (c) 2001 First */",
      "// SPDX-License-Identifier: MIT\n// Copyright 2003 Second",
      "/* Permission is hereby granted, free of charge */",
    ]);
  });

  test("takes a credit that has no word for copyright", () => {
    const source = [
      "/* Rewritten for GIT by Nicolas Pitre, (C) 2005-2007 */",
      "/* © Standalone Holder */",
      "/* Murmur hash. This code is in the public domain. */",
      "/* Cases: (a) none, (b) one, (c) two or more */",
      "/* Execute permission is granted to the file owner class. */",
      "int f(int c); /* is_basic (c) tests a character */",
    ].join("\n");
    expect(noticeComments("delta.c", source)).toEqual([
      "/* Rewritten for GIT by Nicolas Pitre, (C) 2005-2007 */",
      "/* © Standalone Holder */",
      "/* Murmur hash. This code is in the public domain. */",
    ]);
  });

  test("takes a comment that follows code on its line", () => {
    const source = [
      'const char *url = "https://example.org/copyright";',
      "char quote = '\"'; // Copyright 2004 Trailing",
      "                   // Holder",
      "int next; // not a notice",
    ].join("\n");
    expect(noticeComments("trailing.c", source)).toEqual([
      "// Copyright 2004 Trailing\n                   // Holder",
    ]);
    const lifetime = "fn f<'a>(x: &'a str) {} // Copyright 2005 Isn't quoted";
    expect(noticeComments("lifetime.rs", lifetime)).toEqual(["// Copyright 2005 Isn't quoted"]);
    expect(noticeComments("trailing.py", "x = '#' # Copyright 2006 Python\n")).toEqual([
      "# Copyright 2006 Python",
    ]);
  });

  test("takes a permission comment separate from the copyright", () => {
    const permission = "/*\n * Permission to use, copy and modify this software is\n * granted. */";
    const redistribution = "/* You may freely\n * redistribute this file. */";
    const source = `/* Copyright 2001 First */\n${permission}\n${redistribution}\n`;
    expect(noticeComments("permission.c", source)).toEqual([
      "/* Copyright 2001 First */",
      permission,
      redistribution,
    ]);
  });

  test("reads tables and grammars that code is generated from", () => {
    const table = "# Copyright 2009 Table Holder\nMESA_FORMAT_NONE , other , 1\n";
    expect(noticeComments("formats.csv", table)).toEqual(["# Copyright 2009 Table Holder"]);
    const header = "/* Copyright 2018 Prebuilt Holder */";
    expect(noticeComments("config.h.prebuilt", `${header}\n#define SIZE 4\n`)).toEqual([header]);
    const notice = `"copyright" : [ "Copyright: 2014 Grammar Holder", "License: MIT" ]`;
    expect(noticeComments("core.grammar.json", `{ ${notice}, "revision" : 7 }`)).toEqual([notice]);
    const bracketed = '"_comment": ["Copyright [2001] \\"Holder\\"", "All rights reserved."]';
    expect(noticeComments("dawn.json", `{ ${bracketed}, "a": [] }`)).toEqual([bracketed]);
  });

  test("reads the comments of libpng's option tables", () => {
    const copied = "com options.h\ncom\ncom Copyright (c) 2001 Holder";
    const hash = "# Copyright (c) 2002 Other";
    const table = `${hash}\n\n${copied}\n\noption READ\ncom not a notice\n`;
    expect(noticeComments("options.dfa", table)).toEqual([hash, copied]);
  });

  test("leaves out a header that only points at the license file", () => {
    const pointer = "// For the full copyright and license information, please view the LICENSE\n";
    expect(noticeComments("cut.rs", pointer)).toEqual([]);
    expect(noticeComments("cut.rs", `${pointer}// Copyright 2016 Someone\n`)).toHaveLength(1);
  });

  test("reads a C++ header without an extension", () => {
    const source = "// Copyright 2008 First\n#include <cmath>\n";
    expect(noticeComments("Eigen/Core", source)).toEqual(["// Copyright 2008 First"]);
  });

  test("refuses a file without an extension whose notice is not in a C++ comment", () => {
    const script = "#!/bin/sh\n# Copyright 2009 Second\n# https://example.org/license\n";
    expect(() => noticeComments("bin/configure", script)).toThrow(/No comment syntax is known/);
    expect(noticeComments("bin/configure", "#!/bin/sh\n# Builds it.\n")).toEqual([]);
  });

  test.each([
    ["a shell variable", 'NOTICE="Copyright 2009 Second"\n'],
    ["a JSON value", '{ "license": "Copyright 2009 Second" }\n'],
    ["a docstring", '"""Copyright 2009 Second"""\n'],
  ])("refuses a file without an extension whose notice is in %s", (_, text) => {
    expect(() => noticeComments("bin/tool", text)).toThrow(/No comment syntax is known/);
  });

  test("refuses a file whose comments it cannot read", () => {
    expect(() => noticeComments("table.xyz", "Copyright")).toThrow(/No comment syntax is known/);
  });
});

describe("license file names", () => {
  test("match whole licenses, versions and license-first names", () => {
    const plain = ["LICENSE", "COPYING.LIB", "LICENSE-MIT", "LGPL-2.1", "GPLv2", "LGPLv2.1"];
    const named = ["MIT-LICENSE", "MIT-LICENSE.txt", "zlib.license", "BSD-3-Clause", "Apache-2.0"];
    expect(plain.concat(named).filter((name) => !isLicenseFile(name))).toEqual([]);
  });

  test("do not match sources and build files", () => {
    const names = [
      "license.c",
      "copying.h",
      "notice.rs",
      "mit.c",
      "bsd-compat.c",
      "zlib.3",
      "mit.3",
      "zlib.pc",
      "isc.y",
    ];
    expect(names.filter(isLicenseFile)).toEqual([]);
  });
});
