import assert from "node:assert/strict"
import { test } from "bun:test"
import { mislabelLightLinking } from "./mislabel-light-linking.ts"

const HEADER = "BLENDER17-01v0502"
const ENCODER = new TextEncoder()

function pad4(bytes: Uint8Array): Uint8Array {
  const remainder = bytes.length & 3
  if (remainder === 0) return bytes
  return new Uint8Array(Buffer.concat([bytes, new Uint8Array(4 - remainder)]))
}

function int32Bytes(value: number): Uint8Array {
  const buf = new Uint8Array(4)
  new DataView(buf.buffer).setInt32(0, value, true)
  return buf
}

function uint16Bytes(values: readonly number[]): Uint8Array {
  const buf = new Uint8Array(values.length * 2)
  const view = new DataView(buf.buffer)
  for (let i = 0; i < values.length; i += 1) {
    view.setUint16(i * 2, values[i]!, true)
  }
  return buf
}

function buildDna(): Uint8Array {
  const names = pad4(ENCODER.encode("name[64]\0*receiver_collection\0"))
  const types = pad4(ENCODER.encode("char\0LightgroupMembership\0LightLinking\0"))
  const tlens = pad4(uint16Bytes([1, 64, 40]))
  const structs = uint16Bytes([1, 1, 0, 0, 2, 1, 0, 1])
  return new Uint8Array(
    Buffer.concat([
      ENCODER.encode("SDNANAME"),
      int32Bytes(2),
      names,
      ENCODER.encode("TYPE"),
      int32Bytes(3),
      types,
      ENCODER.encode("TLEN"),
      tlens,
      ENCODER.encode("STRC"),
      int32Bytes(2),
      structs,
    ]),
  )
}

function block(code: string, sdnaIndex: number, address: bigint, body: Uint8Array): Uint8Array {
  const head = new Uint8Array(32)
  const view = new DataView(head.buffer)
  head.set(ENCODER.encode(code), 0)
  view.setInt32(4, sdnaIndex, true)
  view.setBigUint64(8, address, true)
  view.setBigInt64(16, BigInt(body.length), true)
  view.setBigInt64(24, body.length > 0 ? 1n : 0n, true)
  return new Uint8Array(Buffer.concat([head, body]))
}

test("relabels LightLinking DATA blocks as 64-byte LightgroupMembership blocks", () => {
  const lightLinkingBody = new Uint8Array(40)
  const bodyView = new DataView(lightLinkingBody.buffer)
  bodyView.setBigUint64(0, 0x12301018n, true)
  bodyView.setBigUint64(8, 0x12302028n, true)

  const input = new Uint8Array(
    Buffer.concat([
      ENCODER.encode(HEADER),
      block("DATA", 1, 0x137e8838n, lightLinkingBody),
      block("DNA1", 0, 0n, buildDna()),
      block("ENDB", 0, 0n, new Uint8Array(0)),
    ]),
  )

  const output = mislabelLightLinking(input)
  const view = new DataView(output.buffer, output.byteOffset, output.byteLength)
  assert.equal(view.getInt32(17 + 4, true), 0, "SDNAnr rewritten to LightgroupMembership")
  assert.equal(view.getBigInt64(17 + 16, true), 64n, "block padded to 64 bytes")
  assert.equal(view.getBigUint64(17 + 32, true), 0x12301018n, "receiver_collection preserved")
  assert.equal(view.getBigUint64(17 + 40, true), 0x12302028n, "blocker_collection preserved")
})
