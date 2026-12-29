import assert from "node:assert/strict"

/** Blender 5 files: a 17-byte header, then blocks with a 32-byte head. */
const MAGIC = "BLENDER17-01v"
const FILE_HEADER_BYTES = 17
const BLOCK_HEAD_BYTES = 32
const BLOCK_ADDRESS_OFFSET = 8
const BLOCK_LENGTH_OFFSET = 16
const POINTER_BYTES = 8
const BLOCK_CODE = { END: "ENDB", SCHEMA: "DNA1" } as const
/** A 32-bit build used to keep bits 3 to 34 of a saved address, so this bit was lost. */
const LOST_BIT = 1n << 36n
const ADDRESS_STEP = 16n

interface Block {
  readonly offset: number
  readonly code: string
  readonly address: bigint
  readonly end: number
}

function readBlocks(view: DataView): readonly Block[] {
  const blocks: Block[] = []
  const text = new TextDecoder()
  let offset = FILE_HEADER_BYTES
  for (;;) {
    const code = text.decode(new Uint8Array(view.buffer, view.byteOffset + offset, 4))
    const length = Number(view.getBigUint64(offset + BLOCK_LENGTH_OFFSET, true))
    const end = offset + BLOCK_HEAD_BYTES + length
    blocks.push({
      offset,
      code,
      address: view.getBigUint64(offset + BLOCK_ADDRESS_OFFSET, true),
      end,
    })
    if (code === BLOCK_CODE.END) return blocks
    offset = end
  }
}

/** New addresses in pairs that differ only in the bit a 32-bit build dropped. */
function collidingAddresses(blocks: readonly Block[]): ReadonlyMap<bigint, bigint> {
  const addresses = Array.from(new Set(blocks.map((block) => block.address))).filter(
    (address) => address !== 0n,
  )
  addresses.sort((left, right) => (left < right ? -1 : 1))
  return new Map(
    addresses.map((address, index) => {
      const pair = BigInt(Math.floor(index / 2) + 1) * ADDRESS_STEP
      return [address, index % 2 === 0 ? pair : pair | LOST_BIT]
    }),
  )
}

function rewritePointers(
  view: DataView,
  block: Block,
  addresses: ReadonlyMap<bigint, bigint>,
): void {
  const lastPointer = block.end - POINTER_BYTES
  for (
    let offset = block.offset + BLOCK_HEAD_BYTES;
    offset <= lastPointer;
    offset += POINTER_BYTES
  ) {
    const replacement = addresses.get(view.getBigUint64(offset, true))
    if (replacement !== undefined) view.setBigUint64(offset, replacement, true)
  }
}

/**
 * Move every block of an uncompressed `.blend` file to a new address. The file means the same,
 * but half of its addresses equal another one once cut to 32 bits.
 */
export function collidePointers(file: Uint8Array): Uint8Array {
  assert.equal(new TextDecoder().decode(file.subarray(0, MAGIC.length)), MAGIC)
  const bytes = file.slice()
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const blocks = readBlocks(view)
  const addresses = collidingAddresses(blocks)
  for (const block of blocks) {
    const moved = addresses.get(block.address)
    if (moved !== undefined) {
      view.setBigUint64(block.offset + BLOCK_ADDRESS_OFFSET, moved, true)
    }
    if (block.code !== BLOCK_CODE.SCHEMA) rewritePointers(view, block, addresses)
  }
  return bytes
}
