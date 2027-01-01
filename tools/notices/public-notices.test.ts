import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { FAMILY } from "../release-schema.ts";
import {
  assertNoticesNameSource,
  publicBytes,
  publicFilename,
  sourceDirections,
} from "./public-notices.ts";

const TAG = "programs-v0.0.99";
const SUMS = `https://packages.waffleos.dev/v1/program-releases/${TAG}/SOURCE-SHA256SUMS`;
const SOURCE = {
  repoRoot: resolve(import.meta.dirname, "../.."),
  sourceCommit: "HEAD",
  releaseTag: TAG,
};

test("released notices open with the way to the source", () => {
  const notices = Buffer.from("# Third-party notices\n");
  for (const path of ["dist/THIRD_PARTY_NOTICES.txt", "dist/rg.NOTICES.txt"]) {
    expect(publicFilename(FAMILY.BASH, path)).toBe("bash-NOTICES.txt");
    const text = Buffer.from(publicBytes(FAMILY.BASH, path, notices, SOURCE)).toString();
    expect(text).toStartWith("# Source code\n");
    expect(text).toContain("bash-source-<SHA-256>.tar.gz");
    expect(text).toContain(`\n${SUMS}\n`);
    expect(text).toEndWith("\n\n# Third-party notices\n");
  }
});

test("every other released file keeps its bytes and its name", () => {
  const wasm = Buffer.from([0, 1, 2]);
  expect(publicFilename(FAMILY.BASH, "dist/bash.wasm")).toBe("bash.wasm");
  expect(publicBytes(FAMILY.BASH, "dist/bash.wasm", wasm, SOURCE)).toBe(wasm);
});

test("the notices of a changed program list the patches with a date", () => {
  expect(sourceDirections(FAMILY.DASH, SOURCE)).toMatch(
    /changed from the upstream releases\. The patches, as of \d{4}-\d\d-\d\d:\n- packages\/dash\/patches\/times-arguments\.patch\n/,
  );
  expect(sourceDirections(FAMILY.BASH, SOURCE)).not.toContain("changed from the upstream");
});

test("a release refuses notices without its own source and changes", () => {
  const notices = `${sourceDirections(FAMILY.DASH, SOURCE)}# Third-party notices\n`;
  const otherTag = { ...SOURCE, releaseTag: "programs-v0.0.98" };
  assertNoticesNameSource(FAMILY.DASH, notices, SOURCE);
  expect(() => assertNoticesNameSource(FAMILY.DASH, notices, otherTag)).toThrow(/does not open/);
  expect(() => assertNoticesNameSource(FAMILY.DASH, "# Notices\n", SOURCE)).toThrow(
    /does not open/,
  );
});
