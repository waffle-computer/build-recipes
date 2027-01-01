import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { librarySources } from "./library-sources.ts";

const NOTICE = "/* Copyright 2001 First */\n";
let root: string;

function write(path: string, text: string): string {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** What a header-only library installs. */
function installedSources() {
  return librarySources({
    sourceDir: join(root, "source"),
    buildDir: join(root, "build"),
    includeDir: join(root, "include"),
    compiled: [],
    inputs: [],
  });
}

beforeEach(() => {
  root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "library-sources-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("library sources", () => {
  test("an installed header is the upstream file it copies, or a generated one", () => {
    write("source/src/copied.h", NOTICE);
    write("source/src/changed.h", NOTICE);
    write("build/unused.h", NOTICE);
    write("include/lib/copied.h", NOTICE);
    write("include/lib/changed.h", "int configured;\n");
    expect(installedSources()).toEqual({ files: ["src/copied.h"], inputs: [], generated: [] });
  });

  test("identical headers with one name are told apart by their directories", () => {
    const paths = ["lib/a/check.h", "lib/b/check.h", "lib/c/check.h"];
    for (const path of paths) {
      write(`source/${path}`, NOTICE);
      write(`include/${path}`, NOTICE);
    }
    expect(installedSources().files).toEqual(paths);
  });

  test("an installed C++ header needs no extension", () => {
    write("source/Core", NOTICE);
    write("include/Core", NOTICE);
    write("include/Version", NOTICE.replace("2001", "2002"));
    const generated = [{ path: "Version", text: "/* Copyright 2002 First */" }];
    expect(installedSources()).toEqual({ files: ["Core"], inputs: [], generated });
  });

  test("a generated header's notice leads back to the file it was made from", () => {
    write("source/config.h.in", `${NOTICE}#define SIZE @SIZE@\n`);
    write("source/config.h.vms", "/* Copyright 2002 Second */\n");
    write("include/config.h", `${NOTICE}#define SIZE 4\n`);
    const generated = [{ path: "config.h", text: NOTICE.trim() }];
    expect(installedSources()).toEqual({ files: [], inputs: ["config.h.in"], generated });
  });

  test("a generated file whose comments cannot be read fails the build", () => {
    write("source/one.c", NOTICE);
    write("include/gen.ipp", NOTICE);
    expect(installedSources).toThrow(/No comment syntax is known for .*gen\.ipp/);
  });
});
