import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
  builtLibraryNotices,
  installLibraryNotices,
  libraryNoticesPath,
  NOTICE_TOOL_FILES,
  type LibraryUpstream,
  type PortedLicense,
} from "./installed-notices.ts";

const MIT_NOTICE = "/* Copyright 2001 Holder\n * SPDX-License-Identifier: MIT */\n";
const APACHE_NOTICE = "/* Copyright 2007 Khronos\n * SPDX-License-Identifier: Apache-2.0 */\n";
const COPYING = "Terms";
const copyingPin = { path: "COPYING", sha256: createHash("sha256").update(COPYING).digest("hex") };

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "installed-notices-"));
  for (const directory of ["source", "build", "include"]) mkdirSync(join(root, directory));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): string {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

function collect(
  compiled: readonly string[],
  upstream: Partial<LibraryUpstream> = {},
  inputs: readonly string[] = [],
) {
  return builtLibraryNotices({
    name: "lib",
    packageRoot: join(root, "package"),
    upstreams: [{ name: "lib", license: "MIT", licenseTexts: [], ...upstream }],
    sourceDir: join(root, "source"),
    buildDir: join(root, "build"),
    includeDir: join(root, "include"),
    compiled,
    inputs,
  });
}

describe("notices of a built library", () => {
  test("ignores files outside the library, such as toolchain headers", () => {
    const compiled = [
      write("source/a.c", MIT_NOTICE),
      write("toolchain/stdio.h", "/* Copyright 2002 Toolchain */"),
    ];
    expect(collect(compiled)).toHaveLength(1);
  });

  test("reads an installed header that no compiled file opens", () => {
    const compiled = [write("source/a.c", MIT_NOTICE)];
    write("source/include/egl.h", APACHE_NOTICE);
    write("include/lib/egl.h", APACHE_NOTICE);
    expect(() => collect(compiled)).toThrow("lib / include/egl.h is Apache-2.0");
    const [, installed] = collect(compiled, { license: "MIT AND Apache-2.0" });
    expect(installed).toEqual({ heading: "lib / include/egl.h", body: APACHE_NOTICE.trim() });
  });

  test("reads what the build generated, and lists a notice it copied once", () => {
    write("source/version.h.in", `${MIT_NOTICE}#define VERSION @VERSION@\n`);
    write("include/version.h", `${MIT_NOTICE}#define VERSION 4\n`);
    const compiled = [
      write("build/version.h", `${MIT_NOTICE}#define VERSION 4\n`),
      write("build/table.c", "// Copyright 2003 Generator\n"),
    ];
    expect(collect(compiled).map(({ heading }) => heading)).toEqual([
      "lib / version.h.in and 1 more",
      "lib / table.c",
    ]);
  });

  test("rejects a file whose license the lock does not declare", () => {
    const choice = write("source/a.c", "/* SPDX-License-Identifier: Apache-2.0 OR MIT */");
    const other = write("source/b.c", "/* SPDX-License-Identifier: BSD-3-Clause */");
    const copyleft = write("source/c.c", "/* SPDX-License-Identifier: GPL-2.0-only */");
    expect(() => collect([choice])).not.toThrow();
    expect(() => collect([other])).toThrow("lib / b.c is BSD-3-Clause");
    expect(() => collect([copyleft])).toThrow("no permitted SPDX branch");
  });

  test("ships or explains every notice in a generator input", () => {
    const compiled = [write("source/a.c", MIT_NOTICE)];
    const generator = [write("source/vendor/gen.py", 'print("Copyright 2004 Printed")\n')];
    const vendor = { directory: "vendor" };
    expect(collect(compiled, vendor, generator)).toHaveLength(2);
    const sha256 = createHash("sha256").update("Copyright 2004 Printed").digest("hex");
    const unshippedNotices = { "gen.py": { reason: "Only a placeholder.", sha256 } };
    expect(collect(compiled, { ...vendor, unshippedNotices }, generator)).toHaveLength(1);
    const unread = [write("source/table.tbl", "; Copyright 2005 Table\n")];
    expect(() => collect(compiled, {}, unread)).toThrow(
      "table.tbl has a notice that cannot be read",
    );
  });

  test("refuses a compiled file whose comments it cannot read", () => {
    const table = write("source/a.tbl", "/* Copyright 2001 Holder */");
    expect(() => collect([table])).toThrow("No comment syntax is known for a.tbl");
  });
});

describe("license files of a built library", () => {
  test("start its notices, and must be the pinned ones", () => {
    const compiled = [write("source/vendor/a.c", MIT_NOTICE)];
    write("source/vendor/COPYING", COPYING);
    const pinned = { directory: "vendor", licenseTexts: [copyingPin] };
    expect(collect(compiled, pinned)[0]).toEqual({ heading: "lib / COPYING", body: COPYING });
    const changed = { directory: "vendor", licenseTexts: [{ ...copyingPin, sha256: "0" }] };
    expect(() => collect(compiled, changed)).toThrow("License text of lib changed");
  });

  test("include those of ported code, which must be in the library", () => {
    const compiled = [write("source/vendor/a.c", MIT_NOTICE)];
    write("package/licenses/COPYING", COPYING);
    const url = "https://example.com/COPYING";
    const ported = { ...copyingPin, path: "licenses/COPYING", covers: "a.c", url };
    const using = (license: PortedLicense) =>
      collect(compiled, { directory: "vendor", portedLicenses: [license] });
    expect(using({ ...ported, statement: "Based on Other." })[0]).toEqual({
      heading: "lib / a.c",
      body: `Covers code from another project. Source: ${url}\n\nBased on Other.\n\n${COPYING}`,
    });
    expect(() => using({ ...ported, sha256: "0" })).toThrow("License text of lib changed");
    expect(() => using({ ...ported, covers: "b.c" })).toThrow("lib is not built from b.c");
  });

  test("must all be installed or excluded", () => {
    const compiled = [write("source/bundled/a.c", MIT_NOTICE)];
    write("source/bundled/LICENSE-other", COPYING);
    write("source/bundled/license.py", "COPYRIGHT = {}\n");
    expect(() => collect(compiled)).toThrow("neither installs nor excludes");
    const excludedLicenses = { "bundled/LICENSE-other": "Not the license this package takes." };
    expect(() => collect(compiled, { excludedLicenses })).not.toThrow();
    const stale = { ...excludedLicenses, "gone/LICENSE": "No longer compiled." };
    expect(() => collect(compiled, { excludedLicenses: stale })).toThrow("cover nothing in it");
  });
});

test("installs the notices under the library's share/licenses directory", () => {
  installLibraryNotices(root, "lib", [{ heading: "lib / LICENSE", body: "Terms" }]);
  const path = libraryNoticesPath(root, "lib");
  expect(path).toBe(join(root, "share/licenses/lib/NOTICES.txt"));
  expect(readFileSync(path, "utf8")).toBe("## lib / LICENSE\n\nTerms\n");
  expect(() => installLibraryNotices(root, "empty", [])).toThrow("no notices");
});

/** Modules an entry runs, itself included, followed through their relative imports. */
function importedModules(path: string, found = new Set<string>()): ReadonlySet<string> {
  if (found.has(path)) return found;
  found.add(path);
  const source = readFileSync(path, "utf8");
  for (const imported of new Bun.Transpiler({ loader: "ts" }).scanImports(source)) {
    if (imported.path.startsWith(".")) importedModules(join(dirname(path), imported.path), found);
  }
  return found;
}

test("the build keys digest every module that decides the notices", () => {
  const entries = ["installed-notices.ts", "ninja-sources.ts"];
  const modules = new Set(
    entries.flatMap((entry) => Array.from(importedModules(join(import.meta.dirname, entry)))),
  );
  const names = Array.from(modules, (path) => relative(import.meta.dirname, path));
  expect(names.toSorted()).toEqual(NOTICE_TOOL_FILES.toSorted());
});
