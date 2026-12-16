import { brotliCompressSync, gzipSync } from "node:zlib"

/**
 * A minimal TrueType font built in memory: glyph 0 is an empty .notdef and glyph 1, mapped from
 * 'A', is a square with a square hole (two contours, outer clockwise). The same font is also
 * returned gzip-compressed and as WOFF2 with null-transformed glyf and loca tables, so a consumer
 * exercises FreeType's zlib and Brotli paths without a third-party font file.
 */

const UNITS_PER_EM = 1000
export const GLYPH_COUNT = 2
const CONTOURS = 2
const MAX_ZONES = 2
/** maxTwilightPoints through maxComponentDepth. */
const MAXP_HINTING_FIELDS = 8
const ADVANCE = 700
const GLYPH_A = 0x41
const SFNT_VERSION_TRUETYPE = 0x0001_0000
const HEAD_MAGIC = 0x5f0f_3cf5
const LONG_LOCA = 1
const CMAP_PLATFORM_WINDOWS = 3
const CMAP_ENCODING_UNICODE_BMP = 1
const CMAP_FORMAT_SEGMENT_DELTA = 4
const CMAP_LAST_SEGMENT = 0xffff
const POINT_ON_CURVE = 0x01
const SFNT_HEADER_BYTES = 12
const SFNT_RECORD_BYTES = 16
const WOFF2_SIGNATURE = 0x774f_4632
const WOFF2_HEADER_BYTES = 48
/** WOFF2 transform version 3 on glyf and loca means "stored untransformed". */
const WOFF2_NULL_TRANSFORM = 0xc0
/** Indices into the WOFF2 known-table list. */
const WOFF2_KNOWN_TAG: Readonly<Record<string, number>> = {
  cmap: 0,
  head: 1,
  hhea: 2,
  hmtx: 3,
  maxp: 4,
  glyf: 10,
  loca: 11,
}
/**
 * FreeType rejects a WOFF2 file shorter than 48 + 20 bytes per table, a size check written for
 * real fonts. A zero-filled private data block, which the format allows at the end, keeps this
 * seven-table font above it.
 */
const WOFF2_PRIVATE_BYTES = 128
const WOFF2_TRANSFORMED_BY_DEFAULT: ReadonlySet<string> = new Set(["glyf", "loca"])

const OUTER = [
  [100, 0],
  [100, 700],
  [600, 700],
  [600, 0],
] as const
const HOLE = [
  [250, 200],
  [450, 200],
  [450, 500],
  [250, 500],
] as const
const BOUNDS = { xMin: 100, yMin: 0, xMax: 600, yMax: 700 } as const

class Writer {
  private readonly bytes: number[] = []
  u8(value: number): this {
    this.bytes.push(value & 0xff)
    return this
  }
  u16(value: number): this {
    return this.u8(value >> 8).u8(value)
  }
  i16(value: number): this {
    return this.u16(value & 0xffff)
  }
  u32(value: number): this {
    return this.u16(value >>> 16).u16(value & 0xffff)
  }
  /** WOFF2 UIntBase128: big-endian groups of seven bits, high bit set on all but the last. */
  base128(value: number): this {
    const groups: number[] = []
    let rest = value
    do {
      groups.unshift(rest & 0x7f)
      rest = Math.floor(rest / 128)
    } while (rest > 0)
    for (const [index, group] of groups.entries()) {
      this.u8(index < groups.length - 1 ? group | 0x80 : group)
    }
    return this
  }
  bytesOf(data: Uint8Array): this {
    for (const byte of data) this.bytes.push(byte)
    return this
  }
  pad4(): this {
    while (this.bytes.length % 4 !== 0) this.bytes.push(0)
    return this
  }
  get length(): number {
    return this.bytes.length
  }
  finish(): Uint8Array {
    return Uint8Array.from(this.bytes)
  }
}

function glyphA(): Uint8Array {
  const points = [...OUTER, ...HOLE]
  const glyph = new Writer()
    .i16(CONTOURS)
    .i16(BOUNDS.xMin)
    .i16(BOUNDS.yMin)
    .i16(BOUNDS.xMax)
    .i16(BOUNDS.yMax)
    .u16(OUTER.length - 1)
    .u16(points.length - 1)
    .u16(0)
  for (let point = 0; point < points.length; point++) glyph.u8(POINT_ON_CURVE)
  let previous = 0
  for (const [x] of points) {
    glyph.i16(x - previous)
    previous = x
  }
  previous = 0
  for (const [, y] of points) {
    glyph.i16(y - previous)
    previous = y
  }
  return glyph.pad4().finish()
}

function tables(): ReadonlyMap<string, Uint8Array> {
  const glyf = glyphA()
  const head = new Writer()
    .u32(SFNT_VERSION_TRUETYPE)
    .u32(SFNT_VERSION_TRUETYPE)
    .u32(0)
    .u32(HEAD_MAGIC)
    .u16(0)
    .u16(UNITS_PER_EM)
    .u32(0)
    .u32(0)
    .u32(0)
    .u32(0)
    .i16(BOUNDS.xMin)
    .i16(BOUNDS.yMin)
    .i16(BOUNDS.xMax)
    .i16(BOUNDS.yMax)
    .u16(0)
    .u16(8)
    .i16(2)
    .i16(LONG_LOCA)
    .i16(0)
  const hhea = new Writer()
    .u32(SFNT_VERSION_TRUETYPE)
    .i16(800)
    .i16(-200)
    .i16(0)
    .u16(ADVANCE)
    .i16(0)
    .i16(0)
    .i16(BOUNDS.xMax)
    .i16(1)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .u16(GLYPH_COUNT)
  // maxp 1.0: glyph, point and contour counts, no composites, two zones, no hinting programs.
  const maxp = new Writer()
    .u32(SFNT_VERSION_TRUETYPE)
    .u16(GLYPH_COUNT)
    .u16(OUTER.length + HOLE.length)
    .u16(CONTOURS)
    .u16(0)
    .u16(0)
    .u16(MAX_ZONES)
  for (let field = 0; field < MAXP_HINTING_FIELDS; field++) maxp.u16(0)
  const hmtx = new Writer().u16(ADVANCE).i16(0).u16(ADVANCE).i16(BOUNDS.xMin)
  const loca = new Writer().u32(0).u32(0).u32(glyf.length)
  const subtableLength = 32
  const cmap = new Writer()
    .u16(0)
    .u16(1)
    .u16(CMAP_PLATFORM_WINDOWS)
    .u16(CMAP_ENCODING_UNICODE_BMP)
    .u32(12)
    .u16(CMAP_FORMAT_SEGMENT_DELTA)
    .u16(subtableLength)
    .u16(0)
    .u16(4)
    .u16(4)
    .u16(1)
    .u16(0)
    .u16(GLYPH_A)
    .u16(CMAP_LAST_SEGMENT)
    .u16(0)
    .u16(GLYPH_A)
    .u16(CMAP_LAST_SEGMENT)
    .i16(1 - GLYPH_A)
    .i16(1)
    .u16(0)
    .u16(0)
  return new Map([
    ["cmap", cmap.finish()],
    ["glyf", glyf],
    ["head", head.finish()],
    ["hhea", hhea.finish()],
    ["hmtx", hmtx.finish()],
    ["loca", loca.finish()],
    ["maxp", maxp.finish()],
  ])
}

function tag(name: string): number {
  return Array.from(name).reduce((value, char) => value * 256 + char.charCodeAt(0), 0)
}

function checksum(data: Uint8Array): number {
  let sum = 0
  for (let offset = 0; offset < data.length; offset += 4) {
    const word =
      ((data[offset] ?? 0) << 24) |
      ((data[offset + 1] ?? 0) << 16) |
      ((data[offset + 2] ?? 0) << 8) |
      (data[offset + 3] ?? 0)
    sum = (sum + (word >>> 0)) >>> 0
  }
  return sum
}

function padded(length: number): number {
  return Math.ceil(length / 4) * 4
}

function sfnt(fontTables: ReadonlyMap<string, Uint8Array>): Uint8Array {
  const count = fontTables.size
  const entrySelector = Math.floor(Math.log2(count))
  const searchRange = 2 ** entrySelector * SFNT_RECORD_BYTES
  const font = new Writer()
    .u32(SFNT_VERSION_TRUETYPE)
    .u16(count)
    .u16(searchRange)
    .u16(entrySelector)
    .u16(count * SFNT_RECORD_BYTES - searchRange)
  let offset = SFNT_HEADER_BYTES + count * SFNT_RECORD_BYTES
  for (const [name, data] of fontTables) {
    font.u32(tag(name)).u32(checksum(data)).u32(offset).u32(data.length)
    offset += padded(data.length)
  }
  for (const data of fontTables.values()) font.bytesOf(data).pad4()
  return font.finish()
}

function woff2(fontTables: ReadonlyMap<string, Uint8Array>, sfntSize: number): Uint8Array {
  const directory = new Writer()
  const stream = new Writer()
  for (const [name, data] of fontTables) {
    const known = WOFF2_KNOWN_TAG[name]
    if (known === undefined) throw new Error(`${name} is not a WOFF2 known table`)
    const transform = WOFF2_TRANSFORMED_BY_DEFAULT.has(name) ? WOFF2_NULL_TRANSFORM : 0
    directory.u8(known | transform).base128(data.length)
    stream.bytesOf(data)
  }
  const compressed = brotliCompressSync(stream.finish())
  const privateOffset = padded(WOFF2_HEADER_BYTES + directory.length + compressed.length)
  const length = privateOffset + WOFF2_PRIVATE_BYTES
  return new Writer()
    .u32(WOFF2_SIGNATURE)
    .u32(SFNT_VERSION_TRUETYPE)
    .u32(length)
    .u16(fontTables.size)
    .u16(0)
    .u32(sfntSize)
    .u32(compressed.length)
    .u16(1)
    .u16(0)
    .u32(0)
    .u32(0)
    .u32(0)
    .u32(privateOffset)
    .u32(WOFF2_PRIVATE_BYTES)
    .bytesOf(directory.finish())
    .bytesOf(compressed)
    .pad4()
    .bytesOf(new Uint8Array(WOFF2_PRIVATE_BYTES))
    .finish()
}

export interface FontFixture {
  readonly ttf: Uint8Array
  readonly gzip: Uint8Array
  readonly woff2: Uint8Array
}

export function fontFixture(): FontFixture {
  const fontTables = tables()
  const ttf = sfnt(fontTables)
  return { ttf, gzip: gzipSync(ttf), woff2: woff2(fontTables, ttf.length) }
}
