import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { parseWasiTarget } from "@waffle-os/runtime/tooling";
import { finishProgramLocaleBuild } from "./prepare.ts";

const CARGO_OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024;

const [program, stableTarget, ...args] = process.argv.slice(2);
assert.ok(program && stableTarget && args.length, "Missing locale Cargo transaction arguments");
const triple = args[args.indexOf("--target") + 1];
assert.ok(args.includes("--target") && triple, "Locale Cargo builds name their WASI target");
const target = parseWasiTarget(triple);
const messages = execFileSync("cargo", args.concat(["--message-format=json-render-diagnostics"]), {
  stdio: ["inherit", "pipe", "inherit"],
  env: process.env,
  encoding: "utf8",
  maxBuffer: CARGO_OUTPUT_LIMIT_BYTES,
});
finishProgramLocaleBuild(process.env, stableTarget, program, target, messages);
