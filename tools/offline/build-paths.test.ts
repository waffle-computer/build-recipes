import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { assertNoBuildPaths, withRustPathMaps } from "./build-paths.ts"

const CHECKOUT_ROOT = resolve(import.meta.dirname, "../..")
const CARGO_ENV = { CARGO_HOME: "/builder/.cargo" }

function programWith(text: string): Uint8Array {
  return Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d]), Buffer.from(`\0${text}\0tail`)])
}

test("a program that names a file of the build machine is refused, with the path in the message", () => {
  const sources = [
    `${CHECKOUT_ROOT}/packages/wink/.build/src/dawn/src/tint/utils/ice/ice.h`,
    `${CARGO_ENV.CARGO_HOME}/registry/src/index.crates.io-1949cf8c6b5b557f/clap-4.6.7/src/lib.rs`,
  ]
  for (const source of sources) {
    expect(() => assertNoBuildPaths("some.wasm", programWith(source), CARGO_ENV)).toThrow(
      `some.wasm contains a path of the build machine: ${source}`,
    )
  }
})

test("mapped names and a neighbour of the checkout folder pass", () => {
  assertNoBuildPaths("diff.wasm", programWith("waffle-recipes/packages/diffutils/fnmatch.c"))
  assertNoBuildPaths("diff.wasm", programWith(`${CHECKOUT_ROOT}-other/fnmatch.c`))
})

test("the rustc options follow the flags a build already has", () => {
  const env = withRustPathMaps({ ...CARGO_ENV, CARGO_ENCODED_RUSTFLAGS: "-Cx" })
  expect(env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f")).toEqual([
    "-Cx",
    `--remap-path-prefix=${CHECKOUT_ROOT}=waffle-recipes`,
    "--remap-path-prefix=/builder/.cargo=cargo-home",
  ])
})
