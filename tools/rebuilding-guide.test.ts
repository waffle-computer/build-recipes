import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const guide = read("REBUILDING.md");

function onlyMatch(path: string, pattern: RegExp): string {
  const values = new Set(Array.from(read(path).matchAll(pattern), (match) => match[1]!));
  expect(values.size).toBe(1);
  return Array.from(values)[0]!;
}

function guideVersion(tool: string): string {
  const row = guide.split("\n").find((line) => line.startsWith(`| [${tool}]`));
  return row!.split("|")[2]!.trim();
}

test("the rebuild guide names the tools that build releases", () => {
  const bun = onlyMatch(".github/workflows/ci.yml", /BUN_VERSION: "([^"]+)"/g);
  const node = onlyMatch(".github/workflows/ci.yml", /NODE_VERSION: "([^"]+)"/g);
  expect(guideVersion("Bun")).toBe(bun);
  expect(guideVersion("Node.js")).toBe(node);
});

test("the rebuild guide names the archives that build releases", () => {
  const actions = ["program-optimizer", "wasi-sdk"]
    .map((name) => read(`.github/actions/${name}/action.yml`))
    .join("\n");
  const archives = Array.from(
    guide.matchAll(/\/download\/([^)]+)\/([^/)]+)\.tar\.gz\)[^`]+`(\w+)`/g),
  );
  expect(archives).toHaveLength(2);
  for (const [, tag, name, sha256] of archives) {
    expect(actions).toContain(`/download/${tag}/`);
    expect(actions).toContain(name!);
    expect(actions).toContain(sha256!);
  }
});
