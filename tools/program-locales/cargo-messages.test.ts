import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { test } from "bun:test";
import { uucoreOutDirectories } from "./cargo-messages.ts";
import { recordProgramLocaleBuild } from "./prepare.ts";
import { selectCatalogs } from "./selection.ts";

const VERSION = "0.13.0";
const executed = (out: string) => JSON.stringify({ reason: "build-script-executed", out_dir: out });

test("only the uucore folders that Cargo reports for the target are selected", () => {
  const build = "/target/wasm32-wasip1/release/build";
  const messages = [
    "   Compiling uucore v0.13.0",
    JSON.stringify({ reason: "compiler-artifact", target: { name: "uucore" } }),
    executed(`${build}/uucore-new/out`),
    executed(`${build}/uucore_procs-a/out`),
    executed("/target/release/build/uucore-host/out"),
    JSON.stringify({ reason: "build-finished", success: true }),
    "",
  ].join("\n");
  assert.deepEqual(uucoreOutDirectories(messages, build), [`${build}/uucore-new/out`]);
});

test("a folder left by an earlier runtime stays out of the catalog proof", () => {
  const root = mkdtempSync(resolve(tmpdir(), "waffle-locale-leftovers-"));
  try {
    const inputs = resolve(root, "inputs");
    const build = resolve(root, "target/wasm32-wasip1/release/build");
    const keys = selectCatalogs("echo", VERSION);
    mkdirSync(inputs);
    writeFileSync(
      resolve(inputs, `${VERSION}.inputs`),
      keys.map((key) => `${key}\t/${key}\n`).join(""),
    );
    const [, current] = ["uucore-old", "uucore-new"].map((name) => {
      const out = resolve(build, name, "out");
      mkdirSync(out, { recursive: true });
      const source = keys.map((key) => `        "${key}" => Some("catalog"),\n`).join("");
      writeFileSync(resolve(out, "embedded_locales.rs"), source);
      writeFileSync(resolve(out, "waffle-program-locale-inputs"), inputs);
      writeFileSync(resolve(out, "waffle-program-locale-version"), VERSION);
      return out;
    });
    assert.ok(current);
    const generated = recordProgramLocaleBuild(
      { WAFFLE_PROGRAM_LOCALE_INPUTS: inputs },
      uucoreOutDirectories(executed(current), build),
    );
    assert.deepEqual(
      generated.map((entry) => dirname(entry.path)),
      [current],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
