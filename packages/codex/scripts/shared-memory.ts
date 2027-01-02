/**
 * Changes how much shared memory a linked program begins with and how much it may have, as linking it again with
 * `--initial-memory` and `--max-memory` would. The Rust SDK links every program with threads for at most 32 MiB.
 */
import assert from "node:assert/strict"

const PAGE_BYTES = 65_536
const HEADER_BYTES = 8
const SECTION_IMPORT = 2
const SECTION_MEMORY = 5
const MORE = 0x80
const LOW_BITS = 0x7f
const MAX_NUMBER = 0xffff_ffff
const MAX_NUMBER_BYTES = 5
/** 4 GiB, all that a 32-bit program can address. */
const MAX_PAGES = 65_536
const KIND = { FUNCTION: 0, TABLE: 1, MEMORY: 2, GLOBAL: 3, TAG: 4 } as const
/** A shared memory with a maximum. */
const SHARED_LIMITS = 3
const HAS_MAXIMUM = 1
/** One byte each: funcref, externref and i32, i64, f32, f64, v128. Longer types aren't understood here. */
const REFERENCE_TYPES: ReadonlySet<number> = new Set([0x70, 0x6f])
const VALUE_TYPES: ReadonlySet<number> = new Set([0x7f, 0x7e, 0x7d, 0x7c, 0x7b, 0x70, 0x6f])

export interface MemoryLimits {
  readonly initialBytes: number
  readonly maximumBytes: number
}

export class Reader {
  at: number
  private readonly bytes: Uint8Array
  private readonly end: number
  constructor(bytes: Uint8Array, at: number, end: number) {
    this.bytes = bytes
    this.at = at
    this.end = end
  }
  byte(): number {
    assert.ok(this.at < this.end, "The program ends too early")
    return this.bytes[this.at++]
  }
  /** An unsigned number of 32 bits. */
  number(): number {
    let value = 0
    for (let index = 0; index < MAX_NUMBER_BYTES; index++) {
      const byte = this.byte()
      value += (byte & LOW_BITS) * MORE ** index
      if (byte >= MORE) continue
      assert.ok(value <= MAX_NUMBER, "A number is too large")
      return value
    }
    throw new Error("A number is too long")
  }
  skip(count: number): void {
    assert.ok(count <= this.end - this.at, "The program ends too early")
    this.at += count
  }
  text(): void {
    this.skip(this.number())
  }
  type(known: ReadonlySet<number>): void {
    const type = this.byte()
    assert.ok(known.has(type), `Unknown type ${type}`)
  }
  limits(): void {
    const flags = this.byte()
    assert.ok(flags <= HAS_MAXIMUM, `Unknown limits ${flags}`)
    this.number()
    if (flags & HAS_MAXIMUM) this.number()
  }
}

function encoded(value: number): number[] {
  const bytes: number[] = []
  let rest = value
  while (rest >= MORE) {
    bytes.push((rest % MORE) | MORE)
    rest = Math.floor(rest / MORE)
  }
  return bytes.concat(rest)
}

function pagesOf(bytes: number): number {
  assert.equal(bytes % PAGE_BYTES, 0, `${bytes} bytes are no whole number of pages`)
  return bytes / PAGE_BYTES
}

function skipImport(reader: Reader, kind: number): void {
  switch (kind) {
    case KIND.FUNCTION:
      reader.number()
      return
    case KIND.TABLE:
      reader.type(REFERENCE_TYPES)
      reader.limits()
      return
    case KIND.GLOBAL:
      reader.type(VALUE_TYPES)
      reader.skip(1)
      return
    case KIND.TAG:
      reader.skip(1)
      reader.number()
      return
    default:
      throw new Error(`Unknown import kind ${kind}`)
  }
}

export interface Section {
  readonly id: number
  /** Where it begins, and where its contents do and end. */
  readonly start: number
  readonly from: number
  readonly to: number
}

export function sectionsOf(program: Uint8Array): Section[] {
  const reader = new Reader(program, HEADER_BYTES, program.length)
  const sections: Section[] = []
  while (reader.at < program.length) {
    const start = reader.at
    const id = reader.byte()
    const size = reader.number()
    const from = reader.at
    reader.skip(size)
    sections.push({ id, start, from, to: reader.at })
  }
  return sections
}

/** A program can have a second memory of its own beside the one that it imports. */
function rejectOwnMemory(program: Uint8Array, sections: readonly Section[]): void {
  const own = sections.find(({ id }) => id === SECTION_MEMORY)
  if (!own) return
  const count = new Reader(program, own.from, own.to).number()
  assert.equal(count, 0, `The program defines ${count} memories of its own`)
}

interface MemoryImport {
  /** Where its two numbers begin and end. */
  readonly start: number
  readonly end: number
  readonly initial: number
}

/** The only memory of the program. */
function memoryImport(program: Uint8Array, from: number, to: number): MemoryImport {
  const reader = new Reader(program, from, to)
  const memories: MemoryImport[] = []
  for (let left = reader.number(); left > 0; left--) {
    reader.text()
    reader.text()
    const kind = reader.byte()
    if (kind !== KIND.MEMORY) {
      skipImport(reader, kind)
      continue
    }
    assert.equal(reader.byte(), SHARED_LIMITS, "The memory is not shared")
    const start = reader.at
    const initial = reader.number()
    reader.number()
    memories.push({ start, end: reader.at, initial })
  }
  assert.equal(reader.at, to, "The import section has an unknown end")
  assert.equal(memories.length, 1, `The program imports ${memories.length} memories`)
  return memories[0]
}

export function withSharedMemory(program: Uint8Array, limits: MemoryLimits): Uint8Array {
  const [initial, maximum] = [pagesOf(limits.initialBytes), pagesOf(limits.maximumBytes)]
  assert.ok(maximum <= MAX_PAGES, `A program can have ${MAX_PAGES} pages at most`)
  assert.ok(WebAssembly.validate(program as Uint8Array<ArrayBuffer>), "The program is not valid")
  const sections = sectionsOf(program)
  rejectOwnMemory(program, sections)
  const imports = sections.find(({ id }) => id === SECTION_IMPORT)
  assert.ok(imports, "The program imports nothing")
  const { start, from, to } = imports
  const memory = memoryImport(program, from, to)
  assert.ok(initial >= memory.initial, `The program begins with ${memory.initial} pages already`)
  assert.ok(initial <= maximum)
  const numbers = encoded(initial).concat(encoded(maximum))
  const size = to - from - (memory.end - memory.start) + numbers.length
  return Buffer.concat([
    program.subarray(0, start),
    Uint8Array.from([SECTION_IMPORT].concat(encoded(size))),
    program.subarray(from, memory.start),
    Uint8Array.from(numbers),
    program.subarray(memory.end),
  ])
}
