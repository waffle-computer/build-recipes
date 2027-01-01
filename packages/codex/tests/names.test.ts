import assert from "node:assert/strict"
import { test } from "node:test"
import { withoutNames } from "../scripts/names.ts"

const HEADER = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]
/** A custom section with one byte of contents. */
function custom(name: string): number[] {
  const text = Array.from(Buffer.from(name))
  return [0, text.length + 2, text.length].concat(text, 7)
}

test("only the names go", () => {
  const types = [1, 4, 1, 0x60, 0, 0]
  const program = Uint8Array.from(HEADER.concat(custom("names"), types, custom("name")))
  const expected = HEADER.concat(custom("names"), types)
  assert.deepEqual(Array.from(withoutNames(program)), expected)
  assert.deepEqual(Array.from(withoutNames(Uint8Array.from(expected))), expected)
  assert.deepEqual(Array.from(withoutNames(Uint8Array.from(HEADER))), HEADER)
})
