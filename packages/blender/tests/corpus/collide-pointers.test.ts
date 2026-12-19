import assert from "node:assert/strict"
import { test } from "bun:test"
import { collidePointers } from "./collide-pointers.ts"

const HEADER = "BLENDER17-01v0502"
const ADDRESSES = [0x7f0000001000n, 0x7f0000002000n] as const

/** A block head (code, schema index, address, length, count) and its 8-byte body. */
function block(code: string, address: bigint, body: bigint): Uint8Array {
  const bytes = new Uint8Array(40)
  const view = new DataView(bytes.buffer)
  bytes.set(new TextEncoder().encode(code))
  view.setBigUint64(8, address, true)
  view.setBigUint64(16, 8n, true)
  view.setBigUint64(24, 1n, true)
  view.setBigUint64(32, body, true)
  return bytes
}

test("moves blocks and their references to addresses that collide in 32 bits", () => {
  const [first, second] = ADDRESSES
  const parts = [
    new TextEncoder().encode(HEADER),
    block("DATA", first, second),
    block("DATA", second, 42n),
    block("ENDB", 0n, 0n),
  ]
  const moved = collidePointers(new Uint8Array(Buffer.concat(parts)))
  const view = new DataView(moved.buffer)
  const read = (index: number, field: number) => view.getBigUint64(17 + index * 40 + field, true)
  assert.notEqual(read(0, 8), read(1, 8))
  assert.equal(BigInt.asUintN(32, read(0, 8) >> 3n), BigInt.asUintN(32, read(1, 8) >> 3n))
  assert.equal(read(0, 32), read(1, 8), "the reference follows its block")
  assert.equal(read(1, 32), 42n, "other data stays")
})
