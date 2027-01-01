import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ninjaBuildSources, type BuildSources } from "./ninja-sources.ts";

interface FakeBuild {
  /** Inputs of each output, as `ninja -t inputs` lists them. */
  readonly inputs: Readonly<Record<string, readonly string[]>>;
  /** Files a compiler opened for each object. */
  readonly opened: Readonly<Record<string, readonly string[]>>;
  /** Inputs of `build.ninja`, when it has a rule to regenerate it. */
  readonly configured?: readonly string[];
}

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ninja-sources-"));
  mkdirSync(join(root, "build"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function writeSource(path: string, text: string): string {
  const file = join(root, "source", path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** A `ninja` that answers each tool from a file, called as `ninja -C <dir> -t <tool> [name]`. */
function fakeNinja({ inputs, opened, configured }: FakeBuild): string {
  const answer = (name: string, lines: readonly string[]) =>
    writeFileSync(join(root, name), lines.map((line) => `${line}\n`).join(""));
  for (const [output, paths] of Object.entries(inputs)) answer(`inputs-${output}`, paths);
  const deps = Object.entries(opened).flatMap(([object, paths]) =>
    [`${object}: #deps ${paths.length}, deps mtime 1 (VALID)`].concat(
      paths.map((path) => `    ${path}`),
      "",
    ),
  );
  answer("deps-", deps);
  answer(
    "targets-all",
    configured ? ["liba.a: LINK", "build.ninja: RERUN_CMAKE"] : ["liba.a: LINK"],
  );
  if (configured) {
    const implicit = configured.map((path) => `    | ${path}`);
    const query = ["build.ninja:", "  input: RERUN_CMAKE"].concat(
      implicit,
      "  outputs:",
      "    all",
    );
    answer("query-build.ninja", query);
  }
  const ninja = join(root, "ninja");
  writeFileSync(ninja, `#!/bin/sh\ncat "${root}/$4-$5"\n`);
  chmodSync(ninja, 0o755);
  return ninja;
}

function buildSources(build: FakeBuild): BuildSources {
  return ninjaBuildSources({
    ninja: fakeNinja(build),
    buildDir: join(root, "build"),
    sourceDir: join(root, "source"),
    outputs: Object.keys(build.inputs),
  });
}

describe("Ninja build sources", () => {
  test("separates compiled files from what the build generates others from", () => {
    const templates = ["config.h.in", "options.h.cmake"];
    const inSource = (path: string) => join(root, "source", path);
    const configured = templates
      .concat("CMakeLists.txt", "lib.pc.in")
      .map((path) => writeSource(path, "# Copyright 2001 Holder\n"));
    const generator = writeSource("generate.py", "print()\n");
    const compiled = writeSource("a.c", "int a;\n");
    const sources = buildSources({
      inputs: { "liba.a": [compiled, generator, "a.o"] },
      opened: { "a.o": [compiled, "../source/a.h"], "host-tool.o": ["../source/host.h"] },
      configured,
    });
    expect(sources.compiled.toSorted()).toEqual(["a.c", "a.h"].map(inSource));
    expect(sources.inputs.toSorted()).toEqual(
      ["config.h.in", "generate.py", "options.h.cmake"].map(inSource),
    );
  });

  test("needs no rule that regenerates the build file", () => {
    const opened = { "a.o": ["../source/a.c", "../source/a.h"] };
    const compiled = ["a.c", "a.h"].map((path) => join(root, "source", path));
    const sources = buildSources({ inputs: { "liba.a": ["a.o"] }, opened });
    expect(sources).toEqual({ compiled, inputs: [] });
  });

  test("fails when one of several outputs has no recorded files", () => {
    const inputs = { "liba.a": ["a.o"], "libb.a": ["b.o"] };
    const opened = { "a.o": ["../source/a.c"] };
    expect(() => buildSources({ inputs, opened })).toThrow("no compiled files for libb.a");
  });

  test("keeps an input of an unknown type only when it has a notice", () => {
    const names = writeSource("names.txt", "glAccum\n");
    const table = writeSource("table.tbl", "; Copyright 2001 Holder\n");
    const opened = { "a.o": ["../source/a.c"] };
    const { inputs } = buildSources({ inputs: { "liba.a": ["a.o", names, table] }, opened });
    expect(inputs).toEqual([table]);
  });

  test("fails when Ninja lists no inputs of the build file", () => {
    const build = { inputs: { "liba.a": ["a.o"] }, opened: { "a.o": ["../source/a.c"] } };
    expect(() => buildSources({ ...build, configured: [] })).toThrow("no inputs of build.ninja");
  });
});
