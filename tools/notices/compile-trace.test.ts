import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { compileTraceEnvironment, readCompileTrace, traceLocation } from "./compile-trace.ts";

const NO_HEADERS = /did not log the headers it opened/;

let trace = "";

function logCompile(directory: string, file: string): void {
  const fragment = `{ "directory": "${directory}", "file": "${file}", "arguments": ["-DX=\\x27"]},`;
  writeFileSync(join(trace, "compiles", `${basename(file)}.json`), `${fragment}\n`);
}

beforeEach(() => {
  trace = mkdtempSync(join(tmpdir(), "compile-trace-"));
  compileTraceEnvironment(trace);
});

afterEach(() => rmSync(trace, { recursive: true, force: true }));

test("lists compiled files and headers outside the toolchain and configure probes", () => {
  for (const file of ["../lib/one.c", "conftest.c", "-", "/dev/null"]) {
    logCompile("/elsewhere/build", file);
  }
  writeFileSync(join(trace, "headers.log"), "./one.h\n/sdk/include/stdio.h\n/elsewhere/two.h\n");
  expect(readCompileTrace(trace, ["/sdk"])).toEqual({
    directories: ["/elsewhere/build"],
    files: ["/elsewhere/lib/one.c", "/elsewhere/two.h"],
    headers: ["one.h"],
  });
});

test("names files the same way in every run", () => {
  const digest = "0123456789abcdef".repeat(4);
  const scratch = join(tmpdir(), "waffle-git-wasi-a1B2c3");
  expect(traceLocation(join(scratch, "git/strbuf.c"))).toBe(
    "<scratch>/waffle-git-wasi-*/git/strbuf.c",
  );
  const repository = resolve(import.meta.dirname, "../..");
  expect(traceLocation(join(repository, "packages/git-wasi/.sources", digest, "git/a.c"))).toBe(
    "<repository>/packages/git-wasi/.sources/*/git/a.c",
  );
  expect(traceLocation("/elsewhere/git/strbuf.c")).toBe("/elsewhere/git/strbuf.c");
});

test("rejects a build that never ran the traced compiler", () => {
  expect(() => readCompileTrace(trace, [])).toThrow(/did not run the traced compiler/);
});

test("rejects a compile without a record of its headers", () => {
  logCompile("/elsewhere", "one.c");
  expect(() => readCompileTrace(trace, [])).toThrow(NO_HEADERS);
  writeFileSync(join(trace, "headers.log"), "");
  expect(() => readCompileTrace(trace, [])).toThrow(NO_HEADERS);
});
