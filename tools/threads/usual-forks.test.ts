import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { u32 } from "../program-symbols-fixture.ts";
import { functionNames } from "./function-names.ts";
import { usualForks, withNumberedForks } from "./usual-forks.ts";

test("the programs with files of copies have a list of the functions they do it from", () => {
  for (const id of ["bash", "git"]) {
    const names = usualForks(id);
    expect(names).toContain("_start");
    const unique = Array.from(new Set(names));
    unique.sort();
    expect(names).toEqual(unique);
  }
  expect(usualForks("dash")).toBeUndefined();
  expect(() => usualForks("bash", tmpdir())).toThrow(/usual-forks\.json/);
});

test("a list of usual forks can't name a function by a number that changes", () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-usual-forks-"));
  try {
    mkdirSync(join(root, "packages/bash"), { recursive: true });
    writeFileSync(join(root, "packages/bash/usual-forks.json"), '["_start", "add_1850"]');
    expect(() => usualForks("bash", root)).toThrow(/number that changes: add_1850/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a name in a list stands for every function that the source calls that", () => {
  const names = ["_start", "add", "add_1439", "add_1867", "add_file", "add_file_12", "cmd_add"];
  expect(withNumberedForks(["_start", "add"], names)).toEqual([
    "_start",
    "add",
    "add_1439",
    "add_1867",
  ]);
});

test("reads the names of a program's functions", () => {
  const long = "n".repeat(300);
  const text = (value: string) => u32(value.length).concat(Array.from(Buffer.from(value)));
  const functions = [2, 0].concat(text("add"), [1], text(long));
  const section = text("name").concat([0, 2], text("m"), [1], u32(functions.length), functions);
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const program = Uint8Array.from(header.concat([0], u32(section.length), section));
  expect(functionNames(program)).toEqual(["add", long]);
  expect(() => functionNames(Uint8Array.from(header))).toThrow(/no names/);
});
