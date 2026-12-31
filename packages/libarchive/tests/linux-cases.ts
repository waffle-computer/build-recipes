import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"
import archives from "./archives.json" with { type: "json" }

const archive = (name: keyof typeof archives) => Uint8Array.fromBase64(archives[name])
const unzip = (...args: string[]): LinuxCommand => ({ argv: ["unzip", ...args] })
const methods = { "data.zip": archive("methods") }
const names = { "names.zip": archive("names") }

export const cases: readonly LinuxCase[] = [
  {
    name: "ZIP64 list, test, selective extraction and binary output",
    files: { "data.zip": archive("zip64"), "out/alpha.txt": "keep" },
    run: [
      unzip("-Z1", "data.zip"),
      unzip("-l", "data.zip"),
      unzip("-t", "data.zip"),
      unzip("-p", "data.zip", "tree/sub/binary"),
      unzip("-n", "data.zip", "-d", "out"),
      unzip("-oq", "data.zip", "alpha.txt", "-d", "single"),
    ],
  },
  {
    name: "Deflate, bzip2, LZMA and Zstandard members retain permissions and times",
    files: methods,
    run: [unzip("-t", "data.zip"), unzip("-oq", "data.zip", "-d", "dest")],
  },
  {
    name: "list from a pipe and stream one member",
    run: [
      { ...unzip("-Z1", "-"), stdin: archive("zip64") },
      { ...unzip("-p", "-", "lib/part-0"), stdin: archive("methods") },
    ],
  },
  {
    name: "spaces, long names and newlines",
    files: names,
    run: [unzip("-Z1", "names.zip"), unzip("-o", "names.zip")],
  },
  {
    name: "case-insensitive pattern and text conversion",
    files: names,
    run: [unzip("-C", "-a", "-j", "names.zip", "sub/*.MD")],
  },
  {
    name: "exclude one member and flatten directories",
    files: methods,
    run: [unzip("-j", "data.zip", "-x", "lib/part-1")],
  },
  {
    name: "duplicate names with and without overwrite",
    files: { "dupes.zip": archive("duplicate") },
    run: [unzip("-o", "dupes.zip", "-d", "last"), unzip("-n", "dupes.zip", "-d", "first")],
  },
  {
    name: "parent paths and absolute names are skipped with a warning",
    files: { outside: "untouched", "names.zip": archive("zipPaths"), "out/marker": "" },
    run: [unzip("-o", "names.zip", "-d", "out")],
  },
  {
    name: "bad checksum, unrecognized input and missing file",
    files: { "bad.zip": "damaged archive", "crc.zip": archive("corrupt") },
    run: [unzip("-t", "crc.zip"), unzip("-t", "bad.zip"), unzip("-l", "absent.zip")],
  },
  {
    name: "star matches an invalid byte in UTF-8 and both wildcards match it in C",
    files: { "members.zip": archive("patternZip") },
    run: [
      unzip("-p", "members.zip", "*.txt"),
      unzip("-p", "members.zip", "x?.txt"),
      { ...unzip("-p", "members.zip", "*.txt"), env: { LC_ALL: "C.UTF-8" } },
    ],
  },
]
