import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"
import {
  archiveFile,
  ElfClass,
  ElfData,
  elfFile,
  ElfMachine,
  joinBytes,
  wasmFile,
} from "./object-files.ts"

const encoder = new TextEncoder()

const strings = (...args: string[]): LinuxCommand => ({ argv: ["strings", ...args] })

/** One command for each value of an option. */
const each = (option: string, values: readonly string[], ...files: string[]) =>
  values.map((value) => strings(option, value, ...files))

/** Runs of 3 to 12 characters between bytes that aren't text, with tabs, line ends and Latin-1. */
const mixed = Uint8Array.from(
  "\x01abc\x02four\x03a tab\there\x04line\nfeed\r\nform\ffeed\x7f\xe4\xf6\xfc\xdf\x80twelve chars\0end",
  (character) => character.charCodeAt(0),
)

/** The text in characters of 2 or 4 bytes, after a zero that shifts it by one character. */
function wide(text: string, bytes: number, isLittle: boolean): Uint8Array {
  const characters = Array.from(`\0${text}\0`, (character) => {
    const digits = new Uint8Array(bytes)
    digits[isLittle ? 0 : bytes - 1] = character.charCodeAt(0)
    return digits
  })
  return joinBytes(characters)
}

const wideFiles = {
  utf16be: wide("sixteen big", 2, false),
  utf16le: wide("sixteen little", 2, true),
  utf32be: wide("thirty-two big", 4, false),
  utf32le: wide("thirty-two little", 4, true),
}

/** `strings-1.bin` of upstream's own test: the second string starts at an odd offset. */
const upstreamTest = joinBytes([
  Uint8Array.of(0xaa),
  wide("String1", 2, true).slice(2, -2),
  Uint8Array.of(0xaa),
  wide("String2", 2, true).slice(2, -2),
  Uint8Array.of(0xbb),
])

/** Valid characters of 2, 3 and 4 bytes, then a lone continuation byte and a sequence cut short. */
const unicode = joinBytes([
  encoder.encode("\x01grüße\x02日本語 text\x03🧇 waffle\x04"),
  Uint8Array.of(0x61, 0x62, 0x63, 0x64, 0x80, 0x65, 0x66, 0x67, 0x68, 0),
  Uint8Array.of(0x63, 0x75, 0x74, 0x20, 0x73, 0x68, 0x6f, 0x72, 0x74, 0xe6, 0x97),
])

const LARGE_BYTES = 6 * 1024 * 1024
const LONG_LINE = 1_500_000

/** The same bytes in every run: a linear congruential generator (Numerical Recipes). */
function noise(length: number): Uint8Array {
  let state = 42
  return Uint8Array.from({ length }, () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state >>> 24
  })
}

const { ELF32, ELF64 } = ElfClass
const { LITTLE, BIG } = ElfData
const objects = {
  "x86-64.o": elfFile({ elfClass: ELF64, data: LITTLE, machine: ElfMachine.X86_64 }),
  "aarch64.o": elfFile({ elfClass: ELF64, data: LITTLE, machine: ElfMachine.AARCH64 }),
  "mips64.o": elfFile({ elfClass: ELF64, data: BIG, machine: ElfMachine.MIPS }),
  "riscv32.o": elfFile({ elfClass: ELF32, data: LITTLE, machine: ElfMachine.RISCV }),
  "mips.o": elfFile({ elfClass: ELF32, data: BIG, machine: ElfMachine.MIPS }),
}
const objectNames = Object.keys(objects)
const archive = archiveFile({
  "first.o": objects["x86-64.o"],
  "second.o": objects["aarch64.o"],
  "notes.txt": encoder.encode("a plain member\n"),
})

/** `tools/browser/binutils-acceptance.ts` has the commands that Waffle answers differently. */
export const cases: readonly LinuxCase[] = [
  {
    name: "text in binary data, from a file and from standard input",
    files: { mixed },
    run: [strings("mixed"), strings("-a", "mixed"), { argv: ["strings"], stdin: mixed }],
  },
  {
    name: "shortest length",
    files: { mixed },
    run: each("-n", ["1", "3", "5", "12", "13", "0x5"], "mixed").concat(
      strings("-6", "mixed"),
      strings("-12", "mixed"),
      strings("--bytes=5", "mixed"),
    ),
  },
  {
    name: "offsets",
    files: { mixed },
    run: each("-t", ["d", "o", "x"], "mixed").concat(
      strings("-o", "mixed"),
      strings("--radix=x", "mixed"),
      { argv: ["strings", "-t", "d"], stdin: mixed },
    ),
  },
  {
    name: "all white space",
    files: { mixed },
    run: [
      strings("-w", "mixed"),
      strings("--include-all-whitespace", "-t", "x", "-n", "10", "mixed"),
    ],
  },
  {
    name: "character sizes and byte orders",
    files: { mixed, ...wideFiles },
    run: ["s", "S", "b", "l", "B", "L"].flatMap((encoding) =>
      ["mixed"]
        .concat(Object.keys(wideFiles))
        .map((file) => strings("-t", "d", "-e", encoding, file)),
    ),
  },
  {
    name: "upstream's own test",
    files: { "strings-1.bin": upstreamTest },
    run: [strings("--encoding=l", "strings-1.bin")],
  },
  {
    name: "Unicode",
    files: { unicode },
    run: ["default", "locale", "invalid", "hex", "escape", "highlight"]
      .flatMap((mode) => [
        strings(`--unicode=${mode}`, "unicode"),
        strings("-U", mode[0]!, "unicode"),
      ])
      .concat(strings("-U", "x", "-t", "x", "-n", "7", "unicode")),
  },
  {
    name: "separator",
    files: { mixed },
    run: [
      strings("-s", ", ", "mixed"),
      strings("--output-separator=\n--\n", "-f", "mixed"),
      strings("-s", "", "mixed"),
    ],
  },
  {
    name: "several files and odd names",
    files: {
      "-n": "a leading dash\n",
      "two words\nand a line": "odd name\n",
      größe: "not ASCII\n",
      "deep/er/file": "in a folder\n",
      empty: "",
      link: { link: "deep/er/file" },
    },
    run: [
      strings("-f", "--", "-n", "two words\nand a line", "größe", "deep/er/file", "empty", "link"),
      strings("--print-file-name", "-t", "x", "./-n", "link"),
    ],
  },
  {
    name: "arguments from a file",
    files: { mixed, options: "-n 5\n-t x 'mixed'\n" },
    run: [strings("@options"), strings("@missing")],
  },
  {
    name: "data sections of ELF files",
    files: objects,
    run: objectNames
      .flatMap((name) => [strings("-d", "-t", "x", name), strings("-a", "-t", "x", name)])
      .concat(strings("--data", "-f", ...objectNames), strings("-d", "-", "x86-64.o")),
  },
  {
    name: "object formats by name",
    files: { "x86-64.o": objects["x86-64.o"], module: wasmFile() },
    run: ["elf64-little", "elf32-big", "wasm", "binary", "no-such-format"].flatMap((format) => [
      strings("-d", "-T", format, "x86-64.o", "module"),
      strings(`--target=${format}`, "x86-64.o"),
    ]),
  },
  {
    name: "archives and WebAssembly modules",
    files: { "library.a": archive, module: wasmFile() },
    run: ["-a", "-d"].flatMap((mode) => [
      strings(mode, "-t", "d", "library.a"),
      strings(mode, "-t", "d", "module"),
    ]),
  },
  {
    name: "damaged object files",
    files: {
      "cut.o": objects["x86-64.o"].slice(0, 200),
      "header.o": objects["mips.o"].slice(0, 30),
      "cut.a": archive.slice(0, 90),
      "text.o": "no object file\n",
    },
    run: ["cut.o", "header.o", "cut.a", "text.o"].map((name) => strings("-d", name)),
  },
  {
    name: "files that can't be read",
    files: {
      good: "the others are read\n",
      secret: { text: "nobody reads this\n", mode: 0o000 },
      dangling: { link: "nowhere" },
      "folder/file": "",
    },
    run: [
      strings("missing", "folder", "secret", "dangling", "good/below", "good"),
      strings("-d", "secret", "good"),
    ],
  },
  {
    name: "wrong options",
    files: { mixed },
    run: each("-n", ["0", "many", "5x", ""], "mixed").concat(
      each("-t", ["q", "dd"], "mixed"),
      each("-e", ["z", "ss"], "mixed"),
      each("-U", ["loud"], "mixed"),
      strings("-"),
    ),
  },
  {
    name: "help and version",
    run: [strings("--help"), strings("-H"), strings("--version"), strings("-v")],
  },
  {
    name: "large input",
    // Made when the case runs, not for everybody who imports the list.
    get files() {
      return {
        large: joinBytes([noise(LARGE_BYTES), encoder.encode("\0the last one")]),
        line: "x".repeat(LONG_LINE),
      }
    },
    run: [
      strings("large"),
      strings("-t", "x", "-n", "9", "large"),
      strings("-e", "S", "-n", "24", "large"),
      strings("-f", "line"),
    ],
  },
]
