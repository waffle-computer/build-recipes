import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const WASM_MAGIC_BYTES = [0x00, 0x61, 0x73, 0x6d] as const
const WASM_VERSION_BYTES = [0x01, 0x00, 0x00, 0x00] as const
const WASM_HEADER_BYTES = 8
const WASM_CUSTOM_SECTION_ID = 0
const LEB128_PAYLOAD_MASK = 0x7f
const LEB128_CONTINUE_BIT = 0x80
const LEB128_STEP_BITS = 7
const LEB128_LAST_SHIFT = 28
const LEB128_FIFTH_BYTE_MAX = 0x0f
const FORBIDDEN_NAME_SECTION = "name"
const FORBIDDEN_DEBUG_PREFIX = ".debug_"

interface Leb128Result {
  readonly value: number
  readonly next: number
}

function readU32Leb128(bytes: Uint8Array, offset: number): Leb128Result {
  let value = 0
  let shift = 0
  let pos = offset
  while (pos < bytes.byteLength) {
    const byte = bytes[pos]!
    pos += 1
    if (shift === LEB128_LAST_SHIFT && byte > LEB128_FIFTH_BYTE_MAX) {
      throw new Error(`Invalid u32 LEB128 varint at byte offset ${offset}`)
    }
    value |= (byte & LEB128_PAYLOAD_MASK) << shift
    if ((byte & LEB128_CONTINUE_BIT) === 0) {
      return { value: value >>> 0, next: pos }
    }
    shift += LEB128_STEP_BITS
  }
  throw new Error(`Truncated u32 LEB128 varint at byte offset ${offset}`)
}

function assertWasmHeader(bytes: Uint8Array): void {
  if (bytes.byteLength < WASM_HEADER_BYTES) {
    throw new Error(`Wasm binary too short (${bytes.byteLength} bytes)`)
  }
  for (let i = 0; i < WASM_MAGIC_BYTES.length; i += 1) {
    if (bytes[i] !== WASM_MAGIC_BYTES[i]) {
      throw new Error(`Invalid Wasm magic byte at index ${i}`)
    }
  }
  for (let i = 0; i < WASM_VERSION_BYTES.length; i += 1) {
    if (bytes[WASM_MAGIC_BYTES.length + i] !== WASM_VERSION_BYTES[i]) {
      throw new Error(`Unsupported Wasm version byte at index ${i}`)
    }
  }
}

function readCustomSectionName(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
  decoder: TextDecoder,
): string {
  const { value: nameLen, next: nameStart } = readU32Leb128(bytes, payloadStart)
  const nameEnd = nameStart + nameLen
  if (nameEnd > payloadEnd) {
    throw new Error(
      `Wasm custom section name extends past section end (${nameEnd} > ${payloadEnd})`,
    )
  }
  return decoder.decode(bytes.subarray(nameStart, nameEnd))
}

export function parseWasmCustomSectionNames(bytes: Uint8Array): string[] {
  assertWasmHeader(bytes)
  const decoder = new TextDecoder()
  const sectionNames: string[] = []
  let pos = WASM_HEADER_BYTES

  while (pos < bytes.byteLength) {
    const sectionId = bytes[pos]!
    pos += 1
    const { value: sectionSize, next: payloadStart } = readU32Leb128(bytes, pos)
    const payloadEnd = payloadStart + sectionSize
    if (payloadEnd > bytes.byteLength) {
      throw new Error(
        `Wasm section ${sectionId} extends past EOF (${payloadEnd} > ${bytes.byteLength})`,
      )
    }
    if (sectionId === WASM_CUSTOM_SECTION_ID) {
      sectionNames.push(readCustomSectionName(bytes, payloadStart, payloadEnd, decoder))
    }
    pos = payloadEnd
  }
  return sectionNames
}

export function findForbiddenDebugOrNameSections(sectionNames: readonly string[]): string[] {
  return sectionNames.filter(
    (section) => section === FORBIDDEN_NAME_SECTION || section.startsWith(FORBIDDEN_DEBUG_PREFIX),
  )
}

export function assertNoDebugOrNameCustomSections(wasmPath: string): void {
  const bytes = new Uint8Array(readFileSync(wasmPath))
  const customSections = parseWasmCustomSectionNames(bytes)
  const forbidden = findForbiddenDebugOrNameSections(customSections)
  assert.deepEqual(
    forbidden,
    [],
    `Expected zero 'name' or '.debug_*' custom sections in ${wasmPath}, found: ${forbidden.join(", ")}`,
  )
}
