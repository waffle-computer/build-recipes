import assert from "node:assert/strict"
import { resolve } from "node:path"

const CHECKOUT_ROOT = resolve(import.meta.dirname, "../..")
/** What compiled output names instead of the folder this repository is checked out in. */
const CHECKOUT_NAME = "waffle-recipes"
const PATH_TAIL = /^[\x21-\x7e]*/
const PATH_TAIL_BYTES = 256

/**
 * C and C++ compiler option for every source, header and generated file below the checkout.
 * `__FILE__` in an assertion would otherwise make the program's bytes depend on the folder.
 */
export const CHECKOUT_PATH_MAP = `-ffile-prefix-map=${CHECKOUT_ROOT}=${CHECKOUT_NAME}`

/** The same for rustc, whose panic locations name their source file. */
export const RUST_CHECKOUT_PATH_MAP = `--remap-path-prefix=${CHECKOUT_ROOT}=${CHECKOUT_NAME}`

const ENCODED_RUSTFLAGS_SEPARATOR = "\x1f"

/** Add the rustc option to a Cargo environment's encoded flags. */
export function withRustCheckoutPathMap(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const flags = [env.CARGO_ENCODED_RUSTFLAGS, RUST_CHECKOUT_PATH_MAP].filter(Boolean)
  return { ...env, CARGO_ENCODED_RUSTFLAGS: flags.join(ENCODED_RUSTFLAGS_SEPARATOR) }
}

/** Fails when a program names a file by the folder this repository is checked out in. */
export function assertNoCheckoutPaths(
  label: string,
  program: Uint8Array,
  checkoutRoot: string = CHECKOUT_ROOT,
): void {
  const bytes = Buffer.from(program.buffer, program.byteOffset, program.byteLength)
  const at = bytes.indexOf(`${checkoutRoot}/`)
  if (at === -1) return
  const [path] = PATH_TAIL.exec(bytes.toString("latin1", at, at + PATH_TAIL_BYTES)) ?? [""]
  assert.fail(`${label} contains a path of the build checkout: ${path}`)
}
