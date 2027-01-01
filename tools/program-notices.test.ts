import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "bun:test";
import { cargoNoticeSections } from "./program-notices.ts";

const REGISTRY = "registry+https://github.com/rust-lang/crates.io-index";
const ZMIJ_REVISION = "7b7cc48b58028e8af7be87e94c0c1c8936f1a57c";

function withCrate(
  files: Readonly<Record<string, string>>,
  run: (pkg: (name: string, source: string | null) => Record<string, unknown>) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "crate-notices-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    run((name, source) => ({
      name,
      version: "1.0.0",
      source,
      manifest_path: join(root, "Cargo.toml"),
    }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a downloaded crate's notices include the licenses of code it bundles", () => {
  const files = {
    "Cargo.toml": "",
    "LICENSE-MIT": "crate",
    COPYRIGHT: "holders",
    "bundled/COPYING": "bundled",
    "src/tables/LICENSE-UNICODE": "tables",
    "src/license.rs": "code",
    ".cache/LICENSE": "hidden",
    "fuzz/Cargo.toml": "",
    "fuzz/LICENSE": "another crate",
  };
  withCrate(files, (pkg) => {
    const headings = (source: string | null) =>
      cargoNoticeSections(pkg("example", source)).map(({ heading }) => heading);
    const root = ["example 1.0.0 / COPYRIGHT", "example 1.0.0 / LICENSE-MIT"];
    assert.deepEqual(
      headings(REGISTRY),
      root.concat([
        "example 1.0.0 / bundled/COPYING",
        "example 1.0.0 / src/tables/LICENSE-UNICODE",
      ]),
    );
    assert.deepEqual(headings(null), root);
  });
});

test("a downloaded crate's notices include those kept only in its sources", () => {
  const files = {
    "Cargo.toml": "",
    LICENSE: "crate",
    "src/queue.rs": "/* Copyright 2010 Queue Author */\nfn queue() {}\n",
    "vendor/table.c": "/* Copyright 2011 Table Author\n   Table terms */\n",
    "tests/queue.rs": "// Copyright 2012 Test Author\n",
  };
  withCrate(files, (pkg) => {
    const headings = (source: string | null) =>
      cargoNoticeSections(pkg("example", source)).map(({ heading }) => heading);
    const local = ["example 1.0.0 / LICENSE", "example 1.0.0 / src/queue.rs"];
    assert.deepEqual(headings(null), local);
    assert.deepEqual(headings(REGISTRY), local.concat("example 1.0.0 / vendor/table.c"));
  });
});

test("a pinned license joins the license files a crate already has", () => {
  const files = {
    "Cargo.toml": "",
    "LICENSE-MIT": "no copyright line",
    ".cargo_vcs_info.json": JSON.stringify({ git: { sha1: ZMIJ_REVISION } }),
  };
  withCrate(files, (pkg) => {
    const sections = cargoNoticeSections({ ...pkg("zmij", REGISTRY), version: "1.0.23" });
    assert.deepEqual(
      sections.map(({ heading }) => heading),
      ["zmij 1.0.23 / LICENSE-MIT", "zmij 1.0.23 / zmij-1.0.23-upstream-MIT.txt"],
    );
    assert.match(sections[1]?.body ?? "", /Copyright \(c\) 2025 Victor Zverovich/);
    assert.throws(
      () => cargoNoticeSections({ ...pkg("zmij", REGISTRY), version: "1.0.24" }),
      /pins the license of zmij 1\.0\.23; pin the one of this version/,
    );
  });
});
