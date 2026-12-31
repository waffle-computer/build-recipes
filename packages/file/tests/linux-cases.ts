import type { Fixture, LinuxCase } from "../../../tools/acceptance/linux-cases.ts"

const encoder = new TextEncoder()
const FOX = "The quick brown fox jumps over the lazy dog.\n"
const TAR_BLOCK_BYTES = 512
const SQLITE_HEADER_BYTES = 100
const SQLITE_PAGE_BYTES = 4096
const LARGE_LINES = 18_000

/** Three times the sentence above, compressed on Linux by each format's own program. */
export const packed = {
  "fox.gz":
    "H4sICKU1V2kC/2ZveC50eHQAC8lIVSgszUzOVkgqyi/PU0jLr1DIKs0tKFbIL0stUigBSuckVlUqpOSn63GF0EwxAOz+hcaHAAAA",
  "fox.bz2":
    "QlpoOTFBWSZTWdTt2PYAABBTgAAQQAEEAD////AgAEFf6qFABo0002jakKAAAAAUYIfEPCyaz26vruyTZSXUaNmK7gzTUQ0VYLNlWLVdVCHpKW7d/F3JFOFCQ1O3Y9g=",
  "fox.xz":
    "/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj4ACGADNdACoaCKIDJWbxS3jFogX/LubZ0iAarTT44h3oQTb63AZpuzzkEDQnCeuzZuPsmPt6RxAAAAAApGClJGvyMoAAAU+HAQAAAINnIYaxxGf7AgAAAAAEWVo=",
  "fox.zst":
    "KLUv/QRYrQEA1AJUaGUgcXVpY2sgYnJvd24gZm94IGp1bXBzIG92ZXIgdGhlIGxhenkgZG9nLgoBAD04qTIVRDcc",
  "fox.zip":
    "UEsDBBQAAAAIAIMYIlzs/oXGMQAAAIcAAAAHAAAAZm94LnR4dAvJSFUoLM1MzlZIKsovz1NIy69QyCrNLShWyC9LLVIoAUrnJFZVKqTkp+txhdBMMQBQSwECFAMUAAAACACDGCJc7P6FxjEAAACHAAAABwAAAAAAAAAAAAAAgAEAAAAAZm94LnR4dFBLBQYAAAAAAQABADUAAABWAAAAAAA=",
} as const
const png = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AAQQxwFgBB0gX7h/C5SAAAAABJRU5ErkJggg==",
)

const unpacked = Object.fromEntries(
  Object.entries(packed).map(([name, text]) => [name, Uint8Array.fromBase64(text)]),
)

/** A POSIX archive with one file and the end of the archive. */
function tarArchive(name: string, content: string): Uint8Array {
  const text = encoder.encode(content)
  const archive = new Uint8Array(TAR_BLOCK_BYTES * 4)
  const put = (offset: number, value: string) => archive.set(encoder.encode(value), offset)
  put(0, name)
  put(100, "0000644\0")
  put(108, "0001750\0")
  put(116, "0001750\0")
  put(124, `${text.length.toString(8).padStart(11, "0")}\0`)
  put(136, "15125633445\0")
  put(148, "        ")
  put(156, "0")
  put(257, "ustar\x0000")
  put(265, "user")
  put(297, "group")
  const sum = archive.subarray(0, TAR_BLOCK_BYTES).reduce((total, byte) => total + byte, 0)
  put(148, `${sum.toString(8).padStart(6, "0")}\0 `)
  archive.set(text, TAR_BLOCK_BYTES)
  return archive
}

/** The head of a 64-bit program for Linux on x86 without sections. */
function elfHeader(): Uint8Array {
  const bytes = new Uint8Array(64)
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0])
  const view = new DataView(bytes.buffer)
  view.setUint16(16, 2, true)
  view.setUint16(18, 62, true)
  view.setUint32(20, 1, true)
  view.setUint16(52, 64, true)
  return bytes
}

function sqliteDatabase(): Uint8Array {
  const bytes = new Uint8Array(SQLITE_PAGE_BYTES)
  bytes.set(encoder.encode("SQLite format 3\0"))
  const view = new DataView(bytes.buffer, 0, SQLITE_HEADER_BYTES)
  view.setUint16(16, SQLITE_PAGE_BYTES)
  bytes.set([1, 1, 0, 64, 32, 32], 18)
  view.setUint32(24, 7)
  view.setUint32(28, 1)
  view.setUint32(40, 3)
  view.setUint32(44, 4)
  view.setUint32(56, 1)
  view.setUint32(92, 7)
  view.setUint32(96, 3_050_002)
  bytes[SQLITE_HEADER_BYTES] = 13
  return bytes
}

function utf16(text: string, isLittleEndian: boolean): Uint8Array {
  const bytes = new Uint8Array(text.length * 2)
  const view = new DataView(bytes.buffer)
  for (let index = 0; index < text.length; index++)
    view.setUint16(index * 2, text.charCodeAt(index), isLittleEndian)
  return bytes
}

const binaries: Readonly<Record<string, Fixture>> = {
  ...unpacked,
  "app.wasm": new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
  archive: tarArchive("fox.txt", FOX),
  "dot.png": png,
  "paper.pdf": "%PDF-1.7\n%\u00e2\u00e3\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
  "phone.db": sqliteDatabase(),
  program: { text: elfHeader(), mode: 0o755 },
  "tone.wav":
    "RIFF\x24\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x40\x1f\0\0\x01\0\x08\0data\0\0\0\0",
  zeros: new Uint8Array(3000),
}

const texts: Readonly<Record<string, Fixture>> = {
  ascii: FOX,
  bigendian: utf16("\ufeffWaffle\n", false),
  bom: "\ufeffWaffle\n",
  "code.c": '#include <stdio.h>\n\nint main(void)\n{\n\tputs("hi");\n\treturn 0;\n}\n',
  "data.json": '{"name": "waffle", "sizes": [1, 2.5, null], "nested": {"a": true}}\n',
  "lines.ndjson": '{"a": 1}\n{"a": 2}\n',
  dos: "one\r\ntwo\r\n",
  empty: "",
  escapes: "\x1b[1mbold\x1b[0m\n",
  latin: new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x63, 0x61, 0x66, 0xe9, 0x0a]),
  littleendian: utf16("\ufeffWaffle\n", true),
  long: `${"word ".repeat(400)}\n`,
  "page.html": "<!DOCTYPE html>\n<html><head><title>Waffle</title></head></html>\n",
  "patch.diff": "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
  "script.py": { text: "#!/usr/bin/env python3\nprint('hi')\n", mode: 0o755 },
  "script.sh": { text: "#!/bin/sh\necho hi\n", mode: 0o755 },
  "table.csv": "name,size\nwaffle,3\nsyrup,4\nbutter,5\n",
  unended: "no newline at the end",
  utf8: "gr\u00fc\u00dfe \u{1f9c7}\n",
  "tree.xml": '<?xml version="1.0" encoding="UTF-8"?>\n<a><b/></a>\n',
}

const FORMS = [[], ["-i"], ["--mime-type"], ["-b", "--mime-encoding"], ["--extension"], ["--apple"]]

const inEachForm = (files: Readonly<Record<string, Fixture>>) =>
  FORMS.map((form) => ({ argv: ["file", ...form, ...Object.keys(files)] as const }))

const MAGIC = [
  "# waffles start with their name",
  "0\tstring\tWAFFLE\tWaffle",
  "!:mime\tapplication/x-waffle",
  "!:ext\twfl",
  ">6\tbyte\tx\tversion %d",
  ">7\tbeshort\t>0\t\\b, %d squares",
  ">9\tregex/c\tsyrup\twith syrup",
  "",
].join("\n")
const waffle = "WAFFLE\x02\0\x24SYRUP\n"

/** Each program that `-z` can start is absent there, on both sides. */
const NO_PROGRAMS = { PATH: "/nowhere" } as const

export const cases: readonly LinuxCase[] = [
  { name: "binary formats in every form of answer", files: binaries, run: inEachForm(binaries) },
  { name: "text formats in every form of answer", files: texts, run: inEachForm(texts) },
  {
    name: "folders, links, devices and what a link leads to",
    files: {
      "folder/inside": FOX,
      link: { link: "folder/inside" },
      "to-folder": { link: "folder" },
      broken: { link: "nowhere" },
      round: { link: "round" },
    },
    run: [
      { argv: ["file", "folder", "link", "to-folder", "broken", "round"] },
      { argv: ["file", "-L", "folder", "link", "to-folder", "broken"] },
      { argv: ["file", "-i", "folder", "link", "to-folder", "broken", "round"] },
      { argv: ["file", "link", "broken"], env: { POSIXLY_CORRECT: "1" } },
      { argv: ["file", "-h", "link"], env: { POSIXLY_CORRECT: "1" } },
      { argv: ["file", "/dev/null", "/dev/zero"] },
      { argv: ["file", "-s", "/dev/null"] },
    ],
  },
  {
    name: "standard input",
    files: { ascii: FOX },
    run: [
      { argv: ["file", "-"], stdin: FOX },
      { argv: ["file", "-b", "--mime-type", "-"], stdin: png },
      { argv: ["file", "-"], stdin: "" },
      { argv: ["file", "ascii", "-", "ascii"], stdin: "#!/bin/sh\n" },
      { argv: ["file", "-z", "-"], stdin: unpacked["fox.gz"] },
      { argv: ["file", "/dev/stdin"], stdin: FOX },
    ],
  },
  {
    name: "names from a list",
    files: { ascii: FOX, "dot.png": png, list: "ascii\ndot.png\nmissing\n" },
    run: [
      { argv: ["file", "-f", "list"] },
      { argv: ["file", "-b", "-f", "list", "ascii"] },
      { argv: ["file", "-f", "-"], stdin: "dot.png\nascii\n" },
      { argv: ["file", "-n", "-f", "-"], stdin: "ascii" },
      { argv: ["file", "-f", "no-list"] },
    ],
  },
  {
    name: "names with spaces, line ends, tabs, bytes above ASCII and a leading dash",
    files: {
      "a b": FOX,
      "line\nend": FOX,
      "tab\there": FOX,
      "gr\u00fc\u00dfe": FOX,
      "-dash": FOX,
      "'quoted\"": FOX,
    },
    run: [
      { argv: ["file", "a b", "line\nend", "tab\there", "gr\u00fc\u00dfe", "'quoted\""] },
      { argv: ["file", "--", "-dash"] },
      { argv: ["file", "-r", "line\nend", "gr\u00fc\u00dfe"], env: { LC_ALL: "C.UTF-8" } },
      { argv: ["file", "gr\u00fc\u00dfe", "a b"], env: { LC_ALL: "C.UTF-8" } },
    ],
  },
  {
    name: "the shape of the lines",
    files: { ascii: FOX, "a-longer-name": FOX },
    run: [
      { argv: ["file", "-F", " =>", "ascii", "a-longer-name"] },
      { argv: ["file", "-N", "ascii", "a-longer-name"] },
      { argv: ["file", "-0", "ascii", "a-longer-name"] },
      { argv: ["file", "-00", "ascii", "a-longer-name"] },
      { argv: ["file", "-b", "ascii", "a-longer-name"] },
    ],
  },
  {
    name: "every match, skipped tests and limits",
    files: { ...binaries, ...texts },
    run: [
      { argv: ["file", "-k", "archive", "fox.zip", "script.py", "program", "code.c"] },
      { argv: ["file", "-k", "-r", "script.sh", "dot.png"] },
      { argv: ["file", "-e", "json", "-e", "csv", "data.json", "table.csv"] },
      { argv: ["file", "-e", "soft", "dot.png", "archive"] },
      { argv: ["file", "-e", "ascii", "-e", "encoding", "utf8", "ascii"] },
      { argv: ["file", "--exclude-quiet", "nonsense", "ascii"] },
      { argv: ["file", "-P", "bytes=4", "dot.png", "archive"] },
      { argv: ["file", "-p", "ascii"] },
      { argv: ["file", "-s", "ascii", "zeros"] },
    ],
  },
  {
    name: "inside compressed files",
    files: {
      ...unpacked,
      "cut.gz": Uint8Array.fromBase64(packed["fox.gz"]).subarray(0, 40),
      "broken.bz2": Uint8Array.fromBase64(packed["fox.bz2"]).fill(0, 20, 40),
      ascii: FOX,
    },
    run: [
      { argv: ["file", "-z", "fox.gz", "fox.bz2", "ascii"] },
      { argv: ["file", "-z", "-i", "fox.gz", "fox.bz2", "ascii"] },
      { argv: ["file", "-Z", "fox.gz", "fox.bz2", "ascii"] },
      { argv: ["file", "-z", "cut.gz", "broken.bz2"] },
      { argv: ["file", "-z", "fox.xz", "fox.zst", "fox.gz"], env: NO_PROGRAMS },
      { argv: ["file", "-Z", "-b", "fox.xz"], env: NO_PROGRAMS },
    ],
  },
  {
    name: "a database of one's own, as text and compiled",
    files: { magic: MAGIC, waffle, ascii: FOX },
    run: [
      { argv: ["file", "-m", "magic", "waffle", "ascii"] },
      { argv: ["file", "-m", "magic", "-i", "waffle"] },
      { argv: ["file", "-m", "magic", "--extension", "waffle"] },
      { argv: ["file", "-C", "-m", "magic"] },
      { argv: ["file", "-m", "magic.mgc", "waffle", "ascii"] },
      { argv: ["file", "-m", "magic.mgc:/usr/share/misc/magic", "waffle", "ascii"] },
      { argv: ["file", "waffle"], env: { MAGIC: "magic.mgc" } },
      { argv: ["file", "-l", "-m", "magic"] },
      { argv: ["file", "-c", "-m", "magic"] },
    ],
  },
  {
    name: "a broken database",
    files: {
      ascii: FOX,
      magic: "0\tnonsense\tx\ty\n0\tstring\n",
      // All of its numbers have digits, because strtol in musl sets errno for one without, and file prints that.
      "short.mgc": "0 byte 1 short",
    },
    run: [
      { argv: ["file", "-m", "magic", "ascii"] },
      { argv: ["file", "-c", "-m", "magic"] },
      { argv: ["file", "-m", "short.mgc", "ascii"] },
      { argv: ["file", "-m", "no-such-magic", "ascii"] },
      { argv: ["file", "-C", "-m", "no-such-magic"] },
    ],
  },
  {
    name: "errors",
    files: {
      ascii: FOX,
      secret: { text: FOX, mode: 0o000 },
      "locked.sh": { text: FOX, mode: 0o111 },
    },
    run: [
      { argv: ["file", "missing", "ascii"] },
      { argv: ["file", "-E", "missing", "ascii"] },
      { argv: ["file", "-i", "missing"] },
      { argv: ["file", "ascii/below"] },
      { argv: ["file", ""] },
      { argv: ["file", "secret", "locked.sh"] },
      { argv: ["file"] },
      { argv: ["file", "-e", "nonsense", "ascii"] },
      { argv: ["file", "-P", "nonsense=1", "ascii"] },
    ],
  },
  {
    name: "large input",
    // Getters, so that the bytes exist only while this case runs.
    get files() {
      return {
        text: Array.from({ length: LARGE_LINES }, (_, line) => `${line} ${FOX}`).join(""),
        data: new Uint8Array(1_000_000).fill(0xfe),
        erased: new Uint8Array(1_000_000).fill(0xff),
      }
    },
    run: [
      { argv: ["file", "text", "data"] },
      { argv: ["file", "-P", "bytes=100000", "text", "data"] },
      // Where a pointer has 32 bits, upstream's test for SIMH tapes takes a start of 0xff bytes for a record.
      { argv: ["file", "-e", "simh", "erased"] },
      // More than the 7 MB that file reads of its input.
      {
        argv: ["file", "-"],
        get stdin() {
          return new Uint8Array(9_000_000).fill(0x20)
        },
      },
    ],
  },
  {
    name: "the version, the help and the whole database",
    run: [{ argv: ["file", "--version"] }, { argv: ["file", "--help"] }, { argv: ["file", "-l"] }],
  },
]
