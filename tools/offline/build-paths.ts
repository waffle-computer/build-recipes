import assert from "node:assert/strict"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

const CHECKOUT_ROOT = resolve(import.meta.dirname, "../..")
/** What compiled output names instead of the folder this repository is checked out in. */
const CHECKOUT_NAME = "waffle-recipes"
/** What compiled output names instead of the folder Cargo unpacks dependencies into. */
const CARGO_HOME_NAME = "cargo-home"
const PATH_TAIL = /^[\x21-\x7e]*/
const PATH_TAIL_BYTES = 256
const ENCODED_RUSTFLAGS_SEPARATOR = "\x1f"

/**
 * C and C++ compiler option for every source, header and generated file below the checkout.
 * `__FILE__` in an assertion would otherwise make the program's bytes depend on the folder.
 */
export const CHECKOUT_PATH_MAP = `-ffile-prefix-map=${CHECKOUT_ROOT}=${CHECKOUT_NAME}`

function cargoHome(env: NodeJS.ProcessEnv): string {
  return resolve(env.CARGO_HOME ?? join(homedir(), ".cargo"))
}

/**
 * Add the same maps for rustc, whose panic locations name their source file, to a Cargo
 * environment's flags. rustc uses the last match, so a Cargo home inside the checkout keeps its name.
 */
export function withRustPathMaps(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const maps = [
    `--remap-path-prefix=${CHECKOUT_ROOT}=${CHECKOUT_NAME}`,
    `--remap-path-prefix=${cargoHome(env)}=${CARGO_HOME_NAME}`,
  ]
  const flags = [env.CARGO_ENCODED_RUSTFLAGS].concat(maps).filter(Boolean)
  return { ...env, CARGO_ENCODED_RUSTFLAGS: flags.join(ENCODED_RUSTFLAGS_SEPARATOR) }
}

/** Fails when a program names a file by the build's checkout or by its Cargo home. */
export function assertNoBuildPaths(
  label: string,
  program: Uint8Array,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const bytes = Buffer.from(program.buffer, program.byteOffset, program.byteLength)
  for (const folder of [CHECKOUT_ROOT, cargoHome(env)]) {
    const at = bytes.indexOf(`${folder}/`)
    if (at === -1) continue
    const [path] = PATH_TAIL.exec(bytes.toString("latin1", at, at + PATH_TAIL_BYTES)) ?? [""]
    assert.fail(`${label} contains a path of the build machine: ${path}`)
  }
}
