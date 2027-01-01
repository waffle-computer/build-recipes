import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const CHECKOUT_ROOT = resolve(import.meta.dirname, "../..");
/** What compiled output names instead of the folder this repository is checked out in. */
const CHECKOUT_NAME = "waffle-recipes";
const ENCODED_RUSTFLAGS_SEPARATOR = "\x1f";
/** Whitespace splits a list of flags, and `=` ends the old path in a compiler's `old=new` map. */
const UNMAPPABLE = /[=\s]/;
/** `/src` or `/wink` is also the end of longer paths, such as a mapped `packages/wink`. */
const MIN_FOLDER_DEPTH = 2;
const PATH_TAIL = /^[\x21-\x7e]*/;
const PATH_TAIL_BYTES = 256;

/** A folder of the build machine, and what compiled output names instead of it. */
interface BuildFolder {
  readonly root: string;
  readonly name: string;
  /** The places in it that builds compile from. They tell its paths from a guest's own. */
  readonly sources: readonly string[];
}

/** Refuses a folder that compilers cannot map. */
function mappableRoot(label: string, root: string): string {
  assert.ok(
    !UNMAPPABLE.test(root),
    `The path of the ${label} must not contain "=" or whitespace, because compilers cannot map it: ${root}`,
  );
  return root;
}

/** Refuses also a folder whose paths look like a guest's or mapped ones, because programs are searched for it. */
function searchableRoot(label: string, root: string): string {
  assert.ok(
    root.split("/").filter(Boolean).length >= MIN_FOLDER_DEPTH,
    `The ${label} must be at least two folders deep, because shorter paths also occur in clean programs: ${root}`,
  );
  return mappableRoot(label, root);
}

function checkoutFolder(checkout: string): BuildFolder {
  return {
    root: searchableRoot("checkout", checkout),
    name: CHECKOUT_NAME,
    sources: ["packages", "tools", "node_modules", "target", ".build", ".waffle-cache"],
  };
}

/** Cargo's home. A relative one is below the checkout, whichever folder a build step runs in. */
export function cargoHome(env: NodeJS.ProcessEnv = process.env): string {
  const { CARGO_HOME: home = "" } = env;
  // Cargo also reads an empty value as unset.
  const root = home === "" ? join(homedir(), ".cargo") : resolve(CHECKOUT_ROOT, home);
  return searchableRoot("Cargo home", root);
}

/** An environment in which Cargo finds the same home from every working directory. */
export function withCargoHome(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, CARGO_HOME: cargoHome(env) };
}

/** Broadest first, because rustc uses the last map that matches. */
function buildFolders(env: NodeJS.ProcessEnv, checkout: string): readonly BuildFolder[] {
  const cargo = { root: cargoHome(env), name: "cargo-home", sources: ["registry", "git"] };
  return [checkoutFolder(checkout), cargo].toSorted((a, b) => a.root.length - b.root.length);
}

function pathMap({ root, name }: Pick<BuildFolder, "root" | "name">): string {
  return `${root}=${name}`;
}

// Every builder imports this file, so a folder that no compiler can map stops it here.
buildFolders(process.env, CHECKOUT_ROOT);

/** C and C++ compiler option that names the files below `folder` by `name` instead. */
export function cPathMap(folder: string, name: string): string {
  return `-ffile-prefix-map=${pathMap({ root: mappableRoot(name, folder), name })}`;
}

/**
 * C and C++ compiler option for every source, header and generated file below the checkout.
 * `__FILE__` in an assertion would otherwise make the program's bytes depend on the folder.
 */
export const CHECKOUT_PATH_MAP = cPathMap(CHECKOUT_ROOT, CHECKOUT_NAME);

/**
 * Add the maps for rustc, whose panic locations name their source file, to a Cargo
 * environment's flags, and fix the Cargo home that they name.
 */
export function withRustPathMaps(
  env: NodeJS.ProcessEnv,
  checkout: string = CHECKOUT_ROOT,
): NodeJS.ProcessEnv {
  const maps = buildFolders(env, checkout).map(
    (folder) => `--remap-path-prefix=${pathMap(folder)}`,
  );
  const flags = [env.CARGO_ENCODED_RUSTFLAGS].concat(maps).filter(Boolean);
  return {
    ...withCargoHome(env),
    CARGO_ENCODED_RUSTFLAGS: flags.join(ENCODED_RUSTFLAGS_SEPARATOR),
  };
}

/**
 * The first path in the bytes that starts with `prefix`. The byte before it says nothing: strings
 * can follow each other without a separator, and a data segment's length can look like a letter.
 */
function findPath(bytes: Buffer, prefix: string): string | undefined {
  const at = bytes.indexOf(prefix);
  if (at === -1) return undefined;
  return PATH_TAIL.exec(bytes.toString("latin1", at, at + PATH_TAIL_BYTES))?.[0];
}

/** Fails when a program names a file by the build's checkout or by its Cargo home. */
export function assertNoBuildPaths(
  label: string,
  program: Uint8Array,
  env: NodeJS.ProcessEnv = process.env,
  checkout: string = CHECKOUT_ROOT,
): void {
  const bytes = Buffer.from(program.buffer, program.byteOffset, program.byteLength);
  for (const { root, sources } of buildFolders(env, checkout)) {
    for (const source of sources) {
      const path = findPath(bytes, `${root}/${source}/`);
      assert.ok(path === undefined, `${label} contains a path of the build machine: ${path}`);
    }
  }
}
