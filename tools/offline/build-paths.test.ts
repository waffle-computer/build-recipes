import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CLEAN_PROGRAM_TEXT, SHORT_BUILD_ROOTS } from "./build-paths-fixture.ts";
import { assertNoBuildPaths, cargoHome, cPathMap, withRustPathMaps } from "./build-paths.ts";

/** The tests start other processes, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

const CHECKOUT_ROOT = resolve(import.meta.dirname, "../..");
const CARGO_ENV = { CARGO_HOME: "/builder/.cargo" };
const REGISTRY_FILE = "registry/src/index.crates.io-1949cf8c6b5b557f/clap-4.6.7/src/lib.rs";
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "waffle-build-paths-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function programWith(text: string): Uint8Array {
  return Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d]), Buffer.from(`\0${text}\0tail`)]);
}

function rustFlags(env: NodeJS.ProcessEnv, checkout?: string): readonly string[] {
  return withRustPathMaps(env, checkout).CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? [];
}

test("a program that names a file of the build machine is refused, with the path in the message", () => {
  for (const checkout of [CHECKOUT_ROOT].concat(SHORT_BUILD_ROOTS)) {
    const source = join(checkout, "packages/wink/.build/src/dawn/src/tint/utils/ice/ice.h");
    const program = programWith(`${CLEAN_PROGRAM_TEXT}\0${source}`);
    expect(() => assertNoBuildPaths("some.wasm", program, CARGO_ENV, checkout)).toThrow(
      `some.wasm contains a path of the build machine: ${source}`,
    );
  }
  for (const home of ["/builder/.cargo"].concat(SHORT_BUILD_ROOTS)) {
    const source = join(home, REGISTRY_FILE);
    const program = programWith(`${CLEAN_PROGRAM_TEXT}\0${source}`);
    expect(() => assertNoBuildPaths("some.wasm", program, { CARGO_HOME: home })).toThrow(
      `some.wasm contains a path of the build machine: ${source}`,
    );
  }
});

test("a path is found whatever byte comes before it", () => {
  const source = `${CHECKOUT_ROOT}/packages/diffutils/lib/fnmatch.c`;
  for (const before of ["unwrap", "@", "/", "9"]) {
    expect(() => assertNoBuildPaths("some.wasm", programWith(before + source))).toThrow(source);
  }
});

test("Rust's sources, guest files and mapped names pass, also when the build folder has a short name", () => {
  const program = programWith(CLEAN_PROGRAM_TEXT);
  assertNoBuildPaths("clean.wasm", program);
  for (const root of SHORT_BUILD_ROOTS) {
    assertNoBuildPaths("clean.wasm", program, CARGO_ENV, root);
    assertNoBuildPaths("clean.wasm", program, { CARGO_HOME: root });
  }
  assertNoBuildPaths("clean.wasm", programWith(`${CHECKOUT_ROOT}-other/packages/fnmatch.c`));
});

test("a folder that compilers cannot map is refused", () => {
  const message = /must not contain "=" or whitespace/;
  for (const folder of ["/work/path=one", "/work/two words", "/work/tab\there"]) {
    expect(() => withRustPathMaps(CARGO_ENV, folder)).toThrow(message);
    expect(() => withRustPathMaps({ CARGO_HOME: folder })).toThrow(message);
  }
  const module = JSON.stringify(resolve(import.meta.dirname, "build-paths.ts"));
  const load = spawnSync(process.execPath, ["-e", `import ${module}`], {
    env: { ...process.env, CARGO_HOME: "/work/two words" },
    encoding: "utf8",
  });
  expect(load.status).not.toBe(0);
  expect(load.stderr).toMatch(message);
});

test("a folder directly below the root is refused, and a deeper one is not", () => {
  const depth = "must be at least two folders deep";
  for (const folder of ["/", "/src", "/wink"]) {
    expect(() => withRustPathMaps(CARGO_ENV, folder)).toThrow(`The checkout ${depth}`);
    expect(() => withRustPathMaps({ CARGO_HOME: folder })).toThrow(`The Cargo home ${depth}`);
    expect(() => assertNoBuildPaths("some.wasm", programWith(""), CARGO_ENV, folder)).toThrow(
      depth,
    );
  }
  for (const folder of ["/home/me/x", "/root/.cargo"]) {
    expect(rustFlags(CARGO_ENV, folder)).toContain(`--remap-path-prefix=${folder}=waffle-recipes`);
    expect(cargoHome({ CARGO_HOME: folder })).toBe(folder);
  }
});

test("only the helper writes a path option", () => {
  const option = "f(file|macro|debug)-prefix-map|remap-path-prefix";
  const args = ["grep", "-lE", option, "--", ":!*.test.ts"];
  const files = execFileSync("git", args, { cwd: CHECKOUT_ROOT, encoding: "utf8" });
  // The other two are tests without the usual suffix, and they check the options of a build.
  expect(files.trim().split("\n")).toEqual([
    "packages/grep/scripts/test-build-route.ts",
    "scripts/test-family-build-routes.ts",
    "tools/offline/build-paths.ts",
  ]);
  expect(cPathMap("/work/jq", "jq")).toBe("-ffile-prefix-map=/work/jq=jq");
  for (const folder of ["/work/path=one/jq", "/work/two words/jq"])
    expect(() => cPathMap(folder, "jq")).toThrow(/must not contain "=" or whitespace/);
  // Programs are not searched for an SDK or a store, so it may be directly below the root.
  expect(cPathMap("/store", "/usr/lib/waffle-static")).toBe(
    "-ffile-prefix-map=/store=/usr/lib/waffle-static",
  );
});

test("the rustc options follow the flags a build already has", () => {
  const flags = rustFlags(
    { ...CARGO_ENV, CARGO_ENCODED_RUSTFLAGS: "-Cx" },
    "/builder/work/checkout",
  );
  expect(flags).toEqual([
    "-Cx",
    "--remap-path-prefix=/builder/.cargo=cargo-home",
    "--remap-path-prefix=/builder/work/checkout=waffle-recipes",
  ]);
});

test("a relative Cargo home is the same folder from every working directory", () => {
  for (const home of ["cache-a", "packages/ripgrep/cache-b"]) {
    const env = withRustPathMaps({ CARGO_HOME: home });
    expect(env.CARGO_HOME).toBe(join(CHECKOUT_ROOT, home));
    expect(env.CARGO_ENCODED_RUSTFLAGS).toContain(`${join(CHECKOUT_ROOT, home)}=cargo-home`);
    const cwd = join(CHECKOUT_ROOT, "packages/ripgrep");
    const module = JSON.stringify(resolve(import.meta.dirname, "build-paths.ts"));
    const script = `import { cargoHome } from ${module}; console.log(cargoHome())`;
    const options = { cwd, env: { ...process.env, CARGO_HOME: home }, encoding: "utf8" } as const;
    const fromPackage = execFileSync(process.execPath, ["-e", script], options);
    expect(fromPackage.trim()).toBe(cargoHome({ CARGO_HOME: home }));
    const leak = programWith(join(CHECKOUT_ROOT, home, REGISTRY_FILE));
    expect(() => assertNoBuildPaths("some.wasm", leak, { CARGO_HOME: home })).toThrow(home);
  }
});

test("rustc names a nested folder by the folder it is, in both directions", () => {
  const nestings = [
    { checkout: "a/checkout", home: "a/checkout/.cargo" },
    { checkout: "b/.cargo/checkout", home: "b/.cargo" },
  ];
  for (const nesting of nestings) {
    const checkout = join(scratch, nesting.checkout);
    const home = join(scratch, nesting.home);
    const flags = rustFlags({ CARGO_HOME: home }, checkout);
    const named = [join(checkout, "packages/x"), join(home, "registry/x")].map((folder) => {
      mkdirSync(folder, { recursive: true });
      const source = join(folder, "probe.rs");
      const object = join(folder, "probe.o");
      writeFileSync(source, "#[unsafe(no_mangle)] pub static PROBE: &str = file!();\n");
      const args = ["--edition=2024", "--crate-type=lib", "--emit=obj", "-o", object, source];
      execFileSync("rustc", args.concat(flags), { cwd: CHECKOUT_ROOT });
      return readFileSync(object, "latin1");
    });
    expect(named[0]).toContain("waffle-recipes/packages/x/probe.rs");
    expect(named[1]).toContain("cargo-home/registry/x/probe.rs");
    for (const object of named) expect(object).not.toContain(scratch);
  }
});
