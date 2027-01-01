import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, setDefaultTimeout, test } from "bun:test";
import { extractPinnedSource, pinnedSourceIdentity, type PinnedSource } from "./pinned-source.ts";
import { sha256Hex } from "./runtime-bootstrap.ts";

/** The tests start other processes, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

const ORIGINAL = "one\n";
const PATCHED = "two\n";
const PATCH = "--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-one\n+two\n";
const MISMATCHED_PATCH = PATCH.replace("-one", "-three");

describe("pinned upstream sources", () => {
  let scratch: string;
  let env: NodeJS.ProcessEnv;
  let unpatched: PinnedSource;

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "pinned-source-"));
    const archives = join(scratch, "archives");
    mkdirSync(join(scratch, "upstream-1.0"));
    mkdirSync(archives);
    writeFileSync(join(scratch, "upstream-1.0/file.txt"), ORIGINAL);
    const tarball = join(scratch, "upstream.tar");
    execFileSync("tar", ["-cf", tarball, "-C", scratch, "upstream-1.0"]);
    const bytes = readFileSync(tarball);
    const sha256 = sha256Hex(bytes);
    writeFileSync(join(archives, `${sha256}.archive`), bytes);
    env = { WAFFLE_UPSTREAM_ARCHIVE_DIR: archives };
    const url = "https://example.invalid/upstream.tar";
    unpatched = { archive: { label: "upstream", url, sha256, bytes: bytes.length }, patches: [] };
  });

  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  function withPatch(name: string, content: string): PinnedSource {
    const file = join(scratch, name);
    writeFileSync(file, content);
    const sha256 = sha256Hex(new TextEncoder().encode(content));
    return { archive: unpatched.archive, patches: [{ file, sha256 }] };
  }

  test("extracts, patches and verifies once, then reuses the tree", async () => {
    const source = withPatch("good.patch", PATCH);
    const directory = join(scratch, "trees/good");
    const verified: string[] = [];
    const verify = (tree: string) => {
      assert.equal(readFileSync(join(tree, "file.txt"), "utf8"), PATCHED);
      verified.push(tree);
    };
    assert.equal(await extractPinnedSource(source, directory, verify, env), directory);
    assert.notEqual(verified[0], directory, "the tree is verified before it appears");
    assert.equal(verified.at(-1), directory);
    // Reuse needs no archive.
    const offline = { WAFFLE_UPSTREAM_ARCHIVE_DIR: join(scratch, "absent") };
    await extractPinnedSource(source, directory, verify, offline);
    assert.deepEqual(readdirSync(join(scratch, "trees")), ["good"]);
  });

  test("concurrent runs publish one tree", async () => {
    const directory = join(scratch, "concurrent/tree");
    const run = () => extractPinnedSource(unpatched, directory, () => {}, env);
    assert.deepEqual(await Promise.all([run(), run()]), [directory, directory]);
    assert.deepEqual(readdirSync(join(scratch, "concurrent")), ["tree"]);
  });

  test("a patch that does not apply, or differs from its digest, leaves no tree", async () => {
    const directory = join(scratch, "failed/tree");
    const mismatched = withPatch("mismatched.patch", MISMATCHED_PATCH);
    await assert.rejects(extractPinnedSource(mismatched, directory, () => {}, env));
    const changed = withPatch("changed.patch", PATCH);
    writeFileSync(join(scratch, "changed.patch"), MISMATCHED_PATCH);
    await assert.rejects(
      extractPinnedSource(changed, directory, () => {}, env),
      /differs from its/,
    );
    assert.ok(!existsSync(directory));
    assert.deepEqual(readdirSync(join(scratch, "failed")), []);
  });

  test("a directory holding another source is refused", async () => {
    const directory = join(scratch, "other/tree");
    await extractPinnedSource(unpatched, directory, () => {}, env);
    const patched = withPatch("other.patch", PATCH);
    assert.notEqual(pinnedSourceIdentity(patched), pinnedSourceIdentity(unpatched));
    await assert.rejects(
      extractPinnedSource(patched, directory, () => {}, env),
      /holds a different source/,
    );
    mkdirSync(join(scratch, "other/unverified"));
    await assert.rejects(
      extractPinnedSource(unpatched, join(scratch, "other/unverified"), () => {}, env),
      /Unverified source directory/,
    );
  });
});
