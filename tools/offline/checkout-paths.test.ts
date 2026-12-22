import { expect, test } from "bun:test"
import { resolve } from "node:path"
import {
  assertNoCheckoutPaths,
  RUST_CHECKOUT_PATH_MAP,
  withRustCheckoutPathMap,
} from "./checkout-paths.ts"

const CHECKOUT_ROOT = resolve(import.meta.dirname, "../..")

function programWith(text: string): Uint8Array {
  return Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d]), Buffer.from(`\0${text}\0tail`)])
}

test("a program that names a file in this checkout is refused, with the path in the message", () => {
  const source = `${CHECKOUT_ROOT}/packages/wink/.build/src/dawn/src/tint/utils/ice/ice.h`
  expect(() => assertNoCheckoutPaths("blender.wasm", programWith(source))).toThrow(
    `blender.wasm contains a path of the build checkout: ${source}`,
  )
})

test("mapped names and a neighbour of the checkout folder pass", () => {
  assertNoCheckoutPaths("diff.wasm", programWith("waffle-recipes/packages/diffutils/fnmatch.c"))
  assertNoCheckoutPaths("diff.wasm", programWith(`${CHECKOUT_ROOT}-other/fnmatch.c`))
})

test("the rustc option follows the flags a build already has", () => {
  const { CARGO_ENCODED_RUSTFLAGS } = withRustCheckoutPathMap({ CARGO_ENCODED_RUSTFLAGS: "-Cx" })
  expect(CARGO_ENCODED_RUSTFLAGS).toBe(`-Cx\x1f${RUST_CHECKOUT_PATH_MAP}`)
})
