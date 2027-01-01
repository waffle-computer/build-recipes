/** Compressed files that gzip itself doesn't write: with a stored text, a chosen name and time, or damage. */

const MAGIC = [0x1f, 0x8b] as const
const DEFLATE = 8
const HAS_NAME = 8
const UNIX = 3
const LAST_STORED_BLOCK = 1
const CRC_POLYNOMIAL = 0xedb88320

export const bytesOf = (text: string) => Array.from(new TextEncoder().encode(text))
export const join = (...parts: readonly (readonly number[] | Uint8Array)[]) =>
  Uint8Array.from(parts.flatMap((part) => Array.from(part)))

const little = (value: number, size: number) =>
  Array.from({ length: size }, (_, index) => (value >>> (8 * index)) & 0xff)

function crcStep(crc: number): number {
  return crc & 1 ? (crc >>> 1) ^ CRC_POLYNOMIAL : crc >>> 1
}

function crc32(bytes: readonly number[]): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = crcStep(crc)
  }
  return ~crc >>> 0
}

export interface Member {
  readonly name?: string
  readonly time?: number
  /** Added to the right values at the end of the member. */
  readonly wrongCrc?: number
  readonly wrongLength?: number
}

/** One member with `text` in a stored block. */
export function member(text: string, options: Member = {}): Uint8Array {
  const { name, time = 0, wrongCrc = 0, wrongLength = 0 } = options
  const body = bytesOf(text)
  const header = [...MAGIC, DEFLATE, name === undefined ? 0 : HAS_NAME]
  return join(
    header,
    little(time, 4),
    [0, UNIX],
    name === undefined ? [] : bytesOf(`${name}\0`),
    [LAST_STORED_BLOCK],
    little(body.length, 2),
    little(~body.length, 2),
    body,
    little(crc32(body) + wrongCrc, 4),
    little(body.length + wrongLength, 4),
  )
}

/** The same bytes on both sides, with little to compress. */
export function noise(length: number): Uint8Array {
  let state = 0x2545f491
  return Uint8Array.from({ length }, () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return state >>> 24
  })
}

/** Text with repeats at many distances. */
export function lines(count: number): string {
  const line = (_: unknown, index: number) =>
    `${index} the ${(index * 7919) % 1013} waffles of day ${index % 366}\n`
  return Array.from({ length: count }, line).join("")
}

const hex = (text: string) =>
  Uint8Array.from(text.match(/../g)!, (pair) => Number.parseInt(pair, 16))

/** Files in the other formats that gzip reads, from upstream's own tests. */
export const PACKED_BANANA = hex("1f1e0000000603010100616e6216c8")
export const COMPRESSED_LETTERS = hex(`1f9d90${"61c2840913264c9830".repeat(16)}`)
export const LZH_OF_TWO_BYTES = hex("1fa00001514c9777bef806ee00000000")
export const LZH_OF_ONE_BYTE = hex("1fa0000104c800000000")
/** A streamed zip with sizes of 64 bits and a data descriptor. */
export const ZIPPED_LOREM = hex(
  [
    "504b03042d00080008006e63cf5a00000000ffffffffffffffff05001d006c6f72656d010010000000000000",
    "00000000000000000000005554050001a01e4f684d8f4d6ac5400c83f73d850e1072872e0beda2f404ee8cc8",
    "33ccdf8bedfbd7096fd1c580194bd6a7cf79b2439745479d6d9e307548a76f2873188bd3e384545d6a45c701",
    "36f51ddfa1f60cc2d9d7e58a5caeb43e43fa8e770eca00cdd1ae840d2d8a87e5cdde679de862262956dbc023",
    "7562e8b3e5a0c4506b3bbe848523ffa580a7f82b6a4b6fea42aabc882359a3f9a94569a87a01fc842d8eaa66",
    "bcee67a538e2350e5ee0ffdb2db6c6e1bc1b19ebfd6ec41d1f038f2478c8af26649e5b4d9c99ad59a89bef6f",
    "7f504b07081ef0bc58c9000000000000004401000000000000504b01022dff2d00080008006e63cf5a1ef0bc",
    "58c9000000440100000500090000000000000000000000000000006c6f72656d5554050001a01e4f68504b05",
    "0600000000010001003c000000210100000000",
  ].join(""),
)
