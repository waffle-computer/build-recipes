import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RELEASE_FAMILIES, type KnownFamily } from "../release-schema.ts";
import { requiredSourceInputsForFamily } from "./program-key.ts";

/** The tests start other processes, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

const REPO_ROOT = resolve(import.meta.dirname, "../..");

/** The files that are tracked, or will be with the next commit. */
function sourceFiles(): readonly string[] {
  const listed = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
  const output = execFileSync("git", listed, { cwd: REPO_ROOT, encoding: "utf8" });
  return output.split("\0").filter((path) => path !== "" && existsSync(join(REPO_ROOT, path)));
}

function archivedFiles(family: KnownFamily, files: readonly string[]): readonly string[] {
  const { requiredFiles, requiredTrees, requiredTrackedPrefixes } =
    requiredSourceInputsForFamily(family);
  const prefixes = requiredTrees.map((tree) => `${tree}/`).concat(requiredTrackedPrefixes);
  return files.filter(
    (path) => requiredFiles.includes(path) || prefixes.some((prefix) => path.startsWith(prefix)),
  );
}

describe("the source archive of a family", () => {
  let scratch: string;
  let files: readonly string[];
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "archived-sources-"));
    files = sourceFiles();
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  // An offline rebuild runs from these files alone, and every build driver checks its program's
  // imports with this module.
  for (const family of RELEASE_FAMILIES) {
    test(`${family} holds all that tools/linked-artifacts.ts loads`, () => {
      const root = join(scratch, family);
      const scripts = archivedFiles(family, files).filter((path) => /\.(?:ts|json)$/.test(path));
      for (const path of scripts) cpSync(join(REPO_ROOT, path), join(root, path));
      symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
      const load = `const { LINKED_ARTIFACTS } = await import("./tools/linked-artifacts.ts")
        console.log(LINKED_ARTIFACTS.length > 0)`;
      const loaded = execFileSync(process.execPath, ["-e", load], { cwd: root, encoding: "utf8" });
      expect(loaded.trim()).toBe("true");
    });
  }
});
