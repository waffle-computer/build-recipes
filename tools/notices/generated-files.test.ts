import { describe, expect, test } from "bun:test";
import {
  NO_GENERATED_FILES,
  parseGeneratedFiles,
  updateGeneratedFiles,
} from "./generated-files.ts";

test("a generated file without an origin is rejected", () => {
  const generated = { from: { "<source>/one.c": [] }, written: {} };
  expect(() => parseGeneratedFiles(generated, "list")).toThrow(/one\.c needs the upstream files/);
});

describe("the recorder fills in the template of", () => {
  const recorded = (name: string, members: readonly string[]) =>
    updateGeneratedFiles(NO_GENERATED_FILES, [name], members).from[name];

  test.each([
    ["<source>/config.h", "config.h.in"],
    ["<working directory>/config.h", "src/config.h.in"],
    ["<working directory>/../lib/time.h", "lib/time.in.h"],
    ["<working directory>/../lib/sys/time.h", "lib/sys_time.in.h"],
    ["<scratch>/build-*/include/one.h", "include/one.h.in"],
  ])("%s", (name, template) => {
    const others = ["lib/stat.in.h", "lib/time.c", "README"];
    expect(recorded(name, others.concat(template))).toEqual([template]);
  });

  test("no header in a directory of its own whose base name alone matches", () => {
    expect(recorded("<working directory>/../lib/sys/time.h", ["lib/time.in.h"])).toEqual([]);
    expect(recorded("<working directory>/sys/time.h", ["time.h.in"])).toEqual([]);
  });

  test("no file with two candidates", () => {
    const members = ["one/config.h.in", "two/config.h.in"];
    expect(recorded("<working directory>/config.h", members)).toEqual([]);
  });
});
