/** Small object files with strings in a data section, in read-only data, in code and in no loaded section. */
export const ElfClass = { ELF32: 1, ELF64: 2 } as const
export const ElfData = { LITTLE: 1, BIG: 2 } as const
export const ElfMachine = { MIPS: 8, X86_64: 62, AARCH64: 183, RISCV: 243 } as const

export interface ElfFormat {
  readonly elfClass: (typeof ElfClass)[keyof typeof ElfClass]
  readonly data: (typeof ElfData)[keyof typeof ElfData]
  readonly machine: (typeof ElfMachine)[keyof typeof ElfMachine]
}

const SectionType = { NULL: 0, PROGBITS: 1, STRTAB: 3, NOBITS: 8 } as const
const SectionFlag = { WRITE: 1, ALLOC: 2, EXECUTE: 4 } as const
const SECTION_ALIGNMENT = 8
const RELOCATABLE = 1
const VERSION = 1

interface Section {
  readonly name: string
  readonly type: number
  readonly flags: number
  readonly content: string
}

const sections: readonly Section[] = [
  { name: "", type: SectionType.NULL, flags: 0, content: "" },
  {
    name: ".text",
    type: SectionType.PROGBITS,
    flags: SectionFlag.ALLOC | SectionFlag.EXECUTE,
    content: "\x01in the code\0\x02",
  },
  {
    name: ".data",
    type: SectionType.PROGBITS,
    flags: SectionFlag.ALLOC | SectionFlag.WRITE,
    content: "\x03written data\0abc\0",
  },
  {
    name: ".rodata",
    type: SectionType.PROGBITS,
    flags: SectionFlag.ALLOC,
    content: "read-only data\0grüße\0",
  },
  {
    name: ".bss",
    type: SectionType.NOBITS,
    flags: SectionFlag.ALLOC | SectionFlag.WRITE,
    content: "",
  },
  { name: ".comment", type: SectionType.PROGBITS, flags: 0, content: "\0not loaded\0" },
]

const encoder = new TextEncoder()

export function joinBytes(parts: readonly Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0))
  let at = 0
  for (const part of parts) {
    joined.set(part, at)
    at += part.length
  }
  return joined
}

/** Writes numbers one after the other, in the byte order and address size of the file. */
function fieldWriter({ elfClass, data }: ElfFormat) {
  const parts: Uint8Array[] = []
  const add = (value: number, bytes: number) => {
    const digits = Array.from({ length: bytes }, (_, index) =>
      Number((BigInt(value) >> BigInt(8 * index)) & 0xffn),
    )
    parts.push(Uint8Array.from(data === ElfData.LITTLE ? digits : digits.toReversed()))
  }
  return {
    half: (value: number) => add(value, 2),
    word: (value: number) => add(value, 4),
    address: (value: number) => add(value, elfClass === ElfClass.ELF64 ? 8 : 4),
    raw: (bytes: Uint8Array) => void parts.push(bytes),
    bytes: () => joinBytes(parts),
  }
}

const align = (offset: number) => Math.ceil(offset / SECTION_ALIGNMENT) * SECTION_ALIGNMENT

/** A relocatable file. The section headers come last. */
export function elfFile(format: ElfFormat): Uint8Array {
  const [headerSize, sectionSize] = format.elfClass === ElfClass.ELF64 ? [64, 64] : [52, 40]
  const names = sections.concat({
    name: ".shstrtab",
    type: SectionType.STRTAB,
    flags: 0,
    content: sections
      .map(({ name }) => name)
      .concat(".shstrtab", "")
      .join("\0"),
  })
  const body = fieldWriter(format)
  const headers = fieldWriter(format)
  let offset = align(headerSize)
  let nameOffset = 0
  for (const { name, type, flags, content } of names) {
    const bytes = encoder.encode(content)
    const end = align(offset + bytes.length)
    body.raw(bytes)
    body.raw(new Uint8Array(end - offset - bytes.length))
    headers.word(nameOffset)
    headers.word(type)
    headers.address(flags)
    headers.address(0)
    headers.address(type === SectionType.NULL ? 0 : offset)
    headers.address(type === SectionType.NOBITS ? SECTION_ALIGNMENT : bytes.length)
    headers.word(0)
    headers.word(0)
    headers.address(1)
    headers.address(0)
    nameOffset += name.length + 1
    offset = end
  }
  const file = fieldWriter(format)
  file.raw(encoder.encode("\x7fELF"))
  file.raw(Uint8Array.of(format.elfClass, format.data, VERSION, 0, 0, 0, 0, 0, 0, 0, 0, 0))
  file.half(RELOCATABLE)
  file.half(format.machine)
  file.word(VERSION)
  file.address(0)
  file.address(0)
  file.address(offset)
  file.word(0)
  file.half(headerSize)
  file.half(0)
  file.half(0)
  file.half(sectionSize)
  file.half(names.length)
  file.half(names.length - 1)
  file.raw(new Uint8Array(align(headerSize) - headerSize))
  file.raw(body.bytes())
  file.raw(headers.bytes())
  return file.bytes()
}

/** An archive as `ar` writes it, with short member names. */
export function archiveFile(members: Readonly<Record<string, Uint8Array>>): Uint8Array {
  const parts = Object.entries(members).flatMap(([name, bytes]) => {
    const fields = [
      `${name}/`.padEnd(16),
      "0".padEnd(12),
      "0".padEnd(6),
      "0".padEnd(6),
      "100644".padEnd(8),
      String(bytes.length).padEnd(10),
      "`\n",
    ]
    return [encoder.encode(fields.join("")), bytes, encoder.encode(bytes.length % 2 ? "\n" : "")]
  })
  parts.unshift(encoder.encode("!<arch>\n"))
  return joinBytes(parts)
}

const WasmSection = { CUSTOM: 0, MEMORY: 5, DATA: 11 } as const

/** Everything here is shorter than 128 bytes, so each length is one byte. */
function wasmPart(content: Uint8Array): Uint8Array {
  return joinBytes([Uint8Array.of(content.length), content])
}

/** A module with a name section and one data segment at address 0. */
export function wasmFile(): Uint8Array {
  const data = joinBytes([
    Uint8Array.of(1, 0, 0x41, 0, 0x0b),
    wasmPart(encoder.encode("text in a segment\0")),
  ])
  const custom = joinBytes([
    wasmPart(encoder.encode("name")),
    Uint8Array.of(0),
    wasmPart(wasmPart(encoder.encode("module name"))),
  ])
  return joinBytes([
    encoder.encode("\0asm"),
    Uint8Array.of(1, 0, 0, 0),
    Uint8Array.of(WasmSection.MEMORY),
    wasmPart(Uint8Array.of(1, 0, 1)),
    Uint8Array.of(WasmSection.DATA),
    wasmPart(data),
    Uint8Array.of(WasmSection.CUSTOM),
    wasmPart(custom),
  ])
}
