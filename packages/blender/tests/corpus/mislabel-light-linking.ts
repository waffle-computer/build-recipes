import assert from "node:assert/strict"

/** Blender 5 files: a 17-byte header, then blocks with a 32-byte LargeBHead8 head. */
const MAGIC = "BLENDER17-01v"
const FILE_HEADER_BYTES = 17
const BLOCK_HEAD_BYTES = 32
const BLOCK_SDNA_OFFSET = 4
const BLOCK_LENGTH_OFFSET = 16
const BLOCK_COUNT_OFFSET = 24
const BLOCK_CODE = { DATA: "DATA", END: "ENDB", SCHEMA: "DNA1" } as const
const DNA_SECTION = {
  HEADER: "SDNA",
  NAMES: "NAME",
  TYPES: "TYPE",
  TYPE_LENGTHS: "TLEN",
  STRUCTS: "STRC",
} as const
const STRUCT_NAME = {
  LIGHT_LINKING: "LightLinking",
  LIGHTGROUP_MEMBERSHIP: "LightgroupMembership",
} as const
const ALIGN_MASK = 3
const FOURCC_BYTES = 4
const UINT16_BYTES = 2
const INT32_BYTES = 4
const STRUCT_HEADER_BYTES = 4
const STRUCT_FIELD_BYTES = 4

interface Block {
  readonly offset: number
  readonly code: string
  readonly sdnaIndex: number
  readonly length: number
  readonly count: bigint
  readonly bodyOffset: number
  readonly end: number
}

interface StructSchema {
  readonly index: number
  readonly size: number
}

const DECODER = new TextDecoder()

function align4(offset: number): number {
  return (offset + ALIGN_MASK) & ~ALIGN_MASK
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return DECODER.decode(bytes.subarray(offset, offset + FOURCC_BYTES))
}

function readCStringArray(
  bytes: Uint8Array,
  start: number,
  count: number,
): {
  readonly strings: readonly string[]
  readonly nextOffset: number
} {
  const strings: string[] = []
  let offset = start
  for (let i = 0; i < count; i += 1) {
    const end = bytes.indexOf(0, offset)
    assert.ok(end >= offset, "Truncated SDNA string table")
    strings.push(DECODER.decode(bytes.subarray(offset, end)))
    offset = end + 1
  }
  return { strings, nextOffset: align4(offset) }
}

function skipSectionHeader(bytes: Uint8Array, offset: number, expected: string): number {
  assert.equal(readFourCC(bytes, offset), expected)
  return offset + FOURCC_BYTES
}

function parseDnaStructs(dna: Uint8Array): ReadonlyMap<string, StructSchema> {
  const view = new DataView(dna.buffer, dna.byteOffset, dna.byteLength)
  let offset = skipSectionHeader(dna, 0, DNA_SECTION.HEADER)

  offset = skipSectionHeader(dna, offset, DNA_SECTION.NAMES)
  const nameCount = view.getInt32(offset, true)
  offset = readCStringArray(dna, offset + INT32_BYTES, nameCount).nextOffset

  offset = skipSectionHeader(dna, offset, DNA_SECTION.TYPES)
  const typeCount = view.getInt32(offset, true)
  const typesResult = readCStringArray(dna, offset + INT32_BYTES, typeCount)
  offset = typesResult.nextOffset

  offset = skipSectionHeader(dna, offset, DNA_SECTION.TYPE_LENGTHS)
  const typeSizes: number[] = []
  for (let i = 0; i < typeCount; i += 1) {
    typeSizes.push(view.getUint16(offset + i * UINT16_BYTES, true))
  }
  offset = align4(offset + typeCount * UINT16_BYTES)

  offset = skipSectionHeader(dna, offset, DNA_SECTION.STRUCTS)
  const structCount = view.getInt32(offset, true)
  offset += INT32_BYTES

  const structs = new Map<string, StructSchema>()
  for (let index = 0; index < structCount; index += 1) {
    const typeIndex = view.getUint16(offset, true)
    const fieldCount = view.getUint16(offset + UINT16_BYTES, true)
    offset += STRUCT_HEADER_BYTES + fieldCount * STRUCT_FIELD_BYTES
    const name = typesResult.strings[typeIndex]
    const size = typeSizes[typeIndex]
    assert.ok(name !== undefined && size !== undefined, "Invalid SDNA struct type index")
    structs.set(name, { index, size })
  }
  return structs
}

function readBlocks(bytes: Uint8Array): readonly Block[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const blocks: Block[] = []
  let offset = FILE_HEADER_BYTES
  for (;;) {
    const code = readFourCC(bytes, offset)
    const sdnaIndex = view.getInt32(offset + BLOCK_SDNA_OFFSET, true)
    const length = Number(view.getBigInt64(offset + BLOCK_LENGTH_OFFSET, true))
    const count = view.getBigInt64(offset + BLOCK_COUNT_OFFSET, true)
    const bodyOffset = offset + BLOCK_HEAD_BYTES
    const end = bodyOffset + length
    blocks.push({ offset, code, sdnaIndex, length, count, bodyOffset, end })
    if (code === BLOCK_CODE.END) return blocks
    offset = end
  }
}

function rewriteBlockAsLightgroup(
  bytes: Uint8Array,
  block: Block,
  lightgroup: StructSchema,
): Uint8Array {
  const out = new Uint8Array(BLOCK_HEAD_BYTES + lightgroup.size)
  out.set(bytes.subarray(block.offset, block.bodyOffset), 0)
  out.set(bytes.subarray(block.bodyOffset, block.end), BLOCK_HEAD_BYTES)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setInt32(BLOCK_SDNA_OFFSET, lightgroup.index, true)
  view.setBigInt64(BLOCK_LENGTH_OFFSET, BigInt(lightgroup.size), true)
  return out
}

/**
 * Reproduce Blender 4.0's `object_blend_write` bug on an uncompressed `.blend` file:
 * relabel each `LightLinking` DATA block as `LightgroupMembership` and pad it to 64 bytes.
 */
export function mislabelLightLinking(file: Uint8Array): Uint8Array {
  assert.equal(DECODER.decode(file.subarray(0, MAGIC.length)), MAGIC)
  const blocks = readBlocks(file)
  const dnaBlock = blocks.find((block) => block.code === BLOCK_CODE.SCHEMA)
  assert.ok(dnaBlock, "Missing DNA1 block")

  const structs = parseDnaStructs(file.subarray(dnaBlock.bodyOffset, dnaBlock.end))
  const lightLinking = structs.get(STRUCT_NAME.LIGHT_LINKING)
  const lightgroup = structs.get(STRUCT_NAME.LIGHTGROUP_MEMBERSHIP)
  assert.ok(lightLinking, "Missing LightLinking SDNA struct")
  assert.ok(lightgroup, "Missing LightgroupMembership SDNA struct")
  assert.ok(lightgroup.size >= lightLinking.size, "LightgroupMembership smaller than LightLinking")

  const parts: Uint8Array[] = [file.subarray(0, FILE_HEADER_BYTES)]
  let rewritten = 0
  for (const block of blocks) {
    const isLightLinking =
      block.code === BLOCK_CODE.DATA &&
      block.sdnaIndex === lightLinking.index &&
      block.count === 1n &&
      block.length === lightLinking.size
    if (isLightLinking) {
      parts.push(rewriteBlockAsLightgroup(file, block, lightgroup))
      rewritten += 1
      continue
    }
    parts.push(file.subarray(block.offset, block.end))
  }
  assert.ok(rewritten > 0, "Expected at least one LightLinking block to rewrite")
  return new Uint8Array(Buffer.concat(parts))
}
