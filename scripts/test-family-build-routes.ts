import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  runtimeBuildInputs,
  wasiTarget,
  WASI_THREADS_TARGET,
  type WasiGuestVerification,
  type WasiTarget,
} from "@waffle-os/runtime/tooling";
import {
  familyRecipe as hostctlRecipe,
  packageRoot as hostctlRoot,
  releaseDirectory as hostctlRelease,
  targetDirectory as hostctlTarget,
} from "../packages/hostctl/scripts/build-config.ts";
import { buildHostctl } from "../packages/hostctl/scripts/build-hostctl.ts";
import {
  familyRecipe as initRecipe,
  packageRoot as initRoot,
  releaseDirectory as initRelease,
  targetDirectory as initTarget,
} from "../packages/init/scripts/build-config.ts";
import { buildInit } from "../packages/init/scripts/build-init.ts";
import {
  familyRecipe as ripgrepRecipe,
  packageRoot as ripgrepRoot,
  targetDirectory as ripgrepTarget,
  targetRoot as ripgrepTargetRoot,
  workspaceRoot,
} from "../packages/ripgrep/scripts/build-config.ts";
import { buildRipgrep, type Execute } from "../packages/ripgrep/scripts/build-rg.ts";
import {
  familyRecipe as sedRecipe,
  packageRoot as sedRoot,
  releaseDirectory as sedRelease,
  targetDirectory as sedTarget,
} from "../packages/sed/scripts/build-config.ts";
import { buildSed } from "../packages/sed/scripts/build-sed.ts";
import { withRustPathMaps } from "../tools/offline/build-paths.ts";
import { parseRawOnlyArgs } from "../tools/offline/raw-only-args.ts";

const expectedRuntimeRoot = runtimeBuildInputs().root;

interface Call {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

const fixtureFlags = { CARGO_ENCODED_RUSTFLAGS: "fixture-flags" };
const mappedFlags = withRustPathMaps(fixtureFlags).CARGO_ENCODED_RUSTFLAGS;

function capture() {
  const calls: Call[] = [];
  const execute: Execute = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd, env: options.env });
  };
  return { calls, execute };
}

function onlyCall(calls: Call[]) {
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  return call;
}

test("sed uses its own Cargo route and the singular patched-sysroot recipe", () => {
  const { calls, execute } = capture();
  const checks: { path: string; options: WasiGuestVerification }[] = [];
  buildSed({
    execute,
    locales: ({ env, program }) => ({
      ...env,
      CARGO_TARGET_DIR: resolve(workspaceRoot, sedTarget),
      WAFFLE_PROGRAM_LOCALE_INPUTS: program,
    }),
    environment(recipe, target, options) {
      assert.deepEqual(recipe, sedRecipe);
      assert.equal(recipe.root, workspaceRoot);
      assert.equal(recipe.waffle, expectedRuntimeRoot);
      assert.equal(target, sedTarget);
      assert.deepEqual(options, { profile: true });
      return fixtureFlags;
    },
    verifier(path, options = {}) {
      checks.push({ path, options });
    },
  });
  const call = onlyCall(calls);
  assert.equal(call.command, "flock");
  assert.equal(call.cwd, workspaceRoot);
  assert.deepEqual(call.args.slice(5), [
    "build",
    "--locked",
    "--release",
    "--target",
    "wasm32-wasip1",
    "--manifest-path",
    resolve(sedRoot, "Cargo.toml"),
    "-j2",
    "-p",
    "shell-sed",
    "--bin",
    "sed",
  ]);
  assert.equal(call.env.CARGO_ENCODED_RUSTFLAGS, mappedFlags);
  assert.deepEqual(checks, [
    { path: resolve(sedRelease, "sed.wasm"), options: { profile: "shared" } },
  ]);
});

async function checkRipgrep(targetTriple?: WasiTarget) {
  const expected = targetTriple ?? wasiTarget;
  const { calls, execute } = capture();
  const checks: { path: string; options: WasiGuestVerification }[] = [];
  let prepared = 0;
  await buildRipgrep({
    target: targetTriple,
    execute,
    async prepare() {
      prepared++;
    },
    environment(recipe, target, options) {
      assert.deepEqual(recipe, { ...ripgrepRecipe, target: expected });
      assert.equal(recipe.root, workspaceRoot);
      assert.equal(recipe.waffle, expectedRuntimeRoot);
      assert.equal(target, ripgrepTarget);
      assert.deepEqual(options, { profile: true });
      return fixtureFlags;
    },
    verifier(path, options = {}) {
      checks.push({ path, options });
    },
  });
  assert.equal(prepared, 1);
  const call = onlyCall(calls);
  assert.equal(call.command, "cargo");
  assert.equal(call.cwd, resolve(ripgrepRoot, ".sources/ripgrep"));
  assert.deepEqual(
    call.args,
    [
      "build",
      "--locked",
      "--release",
      "--target",
      expected,
      "--bin",
      "rg",
      "--no-default-features",
      "-j2",
    ].concat(targetTriple ? ["--features", "wasi-threads"] : []),
  );
  assert.equal(call.env.CARGO_ENCODED_RUSTFLAGS, mappedFlags);
  assert.equal(call.env.CARGO_PROFILE_RELEASE_OPT_LEVEL, "z");
  assert.equal(call.env.CARGO_PROFILE_RELEASE_LTO, "fat");
  assert.equal(call.env.CARGO_PROFILE_RELEASE_PANIC, "abort");
  assert.equal(call.env.CARGO_PROFILE_RELEASE_CODEGEN_UNITS, "1");
  assert.equal(call.env.CARGO_PROFILE_RELEASE_DEBUG, "0");
  assert.equal(call.env.CARGO_PROFILE_RELEASE_STRIP, "debuginfo");
  assert.equal(call.env.GIT_CEILING_DIRECTORIES, resolve(ripgrepRoot, ".sources"));
  assert.deepEqual(checks, [
    {
      path: resolve(ripgrepTargetRoot, expected, "release/rg.wasm"),
      options: { profile: "shared", target: expected },
    },
  ]);
}

test("ripgrep packages a single-threaded command and builds the parallel gate separately", async () => {
  await checkRipgrep();
  await checkRipgrep(WASI_THREADS_TARGET);
});

test("init uses its standalone Cargo route with continuation fork and sockets", () => {
  const { calls, execute } = capture();
  const checks: { path: string; options: WasiGuestVerification }[] = [];
  buildInit({
    execute,
    environment(recipe, target, options) {
      assert.deepEqual(recipe, initRecipe);
      assert.equal(recipe.root, workspaceRoot);
      assert.equal(recipe.waffle, expectedRuntimeRoot);
      assert.equal(target, initTarget);
      assert.deepEqual(options, { profile: true, forkProfile: "continuation", sockets: true });
      return fixtureFlags;
    },
    verifier(path, options = {}) {
      checks.push({ path, options });
    },
  });
  const call = onlyCall(calls);
  assert.equal(call.command, "cargo");
  assert.equal(call.cwd, workspaceRoot);
  assert.deepEqual(call.args, [
    "build",
    "--offline",
    "--locked",
    "--release",
    "--target",
    "wasm32-wasip1",
    "--manifest-path",
    resolve(initRoot, "Cargo.toml"),
    "--bin",
    "init",
    "-j2",
  ]);
  assert.equal(call.env.CARGO_ENCODED_RUSTFLAGS, mappedFlags);
  assert.deepEqual(checks, [
    {
      path: resolve(initRelease, "init.wasm"),
      options: { profile: "shared", target: "wasm32-wasip1", forkProfile: "continuation" },
    },
  ]);
});

test("hostctl uses its standalone Cargo route with profile and sockets (no fork)", () => {
  const { calls, execute } = capture();
  const checks: { path: string; options: WasiGuestVerification }[] = [];
  buildHostctl({
    execute,
    environment(recipe, target, options) {
      assert.deepEqual(recipe, hostctlRecipe);
      assert.equal(recipe.root, workspaceRoot);
      assert.equal(recipe.waffle, expectedRuntimeRoot);
      assert.equal(target, hostctlTarget);
      assert.deepEqual(options, { profile: true, sockets: true });
      return fixtureFlags;
    },
    verifier(path, options = {}) {
      checks.push({ path, options });
    },
  });
  const call = onlyCall(calls);
  assert.equal(call.command, "cargo");
  assert.equal(call.cwd, workspaceRoot);
  assert.deepEqual(call.args, [
    "build",
    "--offline",
    "--locked",
    "--release",
    "--target",
    "wasm32-wasip1",
    "--manifest-path",
    resolve(hostctlRoot, "Cargo.toml"),
    "--bin",
    "hostctl",
    "-j2",
  ]);
  assert.equal(call.env.CARGO_ENCODED_RUSTFLAGS, mappedFlags);
  assert.deepEqual(checks, [
    {
      path: resolve(hostctlRelease, "hostctl.wasm"),
      options: { profile: "shared", target: "wasm32-wasip1" },
    },
  ]);
});

test("a relative Cargo home is one folder for every Cargo call, also from a package folder", async (context) => {
  const original = process.cwd();
  context.after(() => process.chdir(original));
  process.chdir(ripgrepRoot);
  for (const home of ["cache-a", "cache-b"]) {
    const expected = resolve(workspaceRoot, home);
    const environment = () => ({ ...fixtureFlags, CARGO_HOME: home });
    const { calls, execute } = capture();
    const metadata: NodeJS.ProcessEnv[] = [];
    const verifier = () => {};
    await buildRipgrep({ execute, environment, verifier, prepare: async () => {} });
    buildSed({
      execute,
      environment,
      verifier,
      locales({ env }) {
        metadata.push(env);
        return { ...env, CARGO_TARGET_DIR: resolve(workspaceRoot, sedTarget) };
      },
    });
    const environments = metadata.concat(calls.map((call) => call.env));
    assert.equal(environments.length, 3);
    for (const env of environments) {
      assert.equal(env.CARGO_HOME, expected);
      assert.ok(
        env.CARGO_ENCODED_RUSTFLAGS?.includes(`--remap-path-prefix=${expected}=cargo-home`),
      );
    }
  }
});

for (const family of ["bash", "dash", "hostctl", "init"]) {
  test(`${family} rejects --raw-only with a dangling --sysroot before starting the build`, () => {
    const script = resolve(workspaceRoot, "packages", family, "scripts", `build-${family}.ts`);
    const result = spawnSync(
      process.execPath,
      [
        "--permission",
        "--allow-fs-read=*",
        script,
        "--raw-only",
        "--out",
        "result.wasm",
        "--sysroot",
      ],
      {
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, WAFFLE_UPSTREAM_ARCHIVE_DIR: workspaceRoot },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--sysroot.*(?:argument|path)/i);
  });
}

test("raw builds use the default sysroot only when --sysroot is omitted", () => {
  const args = ["--raw-only", "--out", "result.wasm"];
  const outputPath = resolve("result.wasm");
  assert.deepEqual(parseRawOnlyArgs(args), { outputPath });
  assert.deepEqual(parseRawOnlyArgs(args.concat("--sysroot", "sdk")), {
    outputPath,
    sysroot: resolve("sdk"),
  });
  assert.throws(() => parseRawOnlyArgs(args.concat("--sysroot", "")), /--sysroot/);
  assert.throws(
    () => parseRawOnlyArgs(["--raw-only", "--sysroot", "--out", "result.wasm"]),
    /--sysroot/,
  );
  assert.throws(() => parseRawOnlyArgs(["--raw-only", "--sysroot", "sdk"]), /--out/);
  assert.throws(() => parseRawOnlyArgs(args.concat("--unknown")), /--unknown/);
});
