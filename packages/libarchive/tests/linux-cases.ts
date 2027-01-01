import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"
import archives from "./archives.json" with { type: "json" }

// cp866, cp932, symlink, encrypted and aes are upstream's own test files.
const archive = (name: keyof typeof archives) => Uint8Array.fromBase64(archives[name])
const unzip = (...args: string[]): LinuxCommand => ({ argv: ["unzip", ...args] })
const methods = { "data.zip": archive("methods") }
const utf8 = { LC_ALL: "C.UTF-8" }
const encodedNames = { "cp866.zip": archive("cp866"), "cp932.zip": archive("cp932") }
// Every file of a case is from 2026. The archive has one member from before and two from after.
const ages = { "ages.zip": archive("ages"), "older.txt": "on disk", "newer.txt": "on disk" }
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
  {
    name: "names in old encodings are listed and extracted as UTF-8",
    files: encodedNames,
    run: [
      { ...unzip("-l", "-O", "CP866", "cp866.zip"), env: utf8 },
      { ...unzip("-O", "CP866", "cp866.zip", "-d", "russian"), env: utf8 },
      { ...unzip("-I", "CP932", "cp932.zip", "-d", "japanese"), env: utf8 },
    ],
  },
  {
    name: "an unknown encoding is refused",
    files: encodedNames,
    run: [{ ...unzip("-l", "-O", "NO-SUCH-CHARSET", "cp866.zip"), env: utf8 }],
  },
  {
    name: "traditional encryption with the right and a wrong password",
    files: { "secret.zip": archive("encrypted") },
    run: [
      unzip("-P", "12345678", "secret.zip", "-d", "right"),
      unzip("-P", "wrong", "secret.zip", "-d", "wrong"),
    ],
  },
  {
    name: "AES encryption is refused",
    files: { "aes.zip": archive("aes") },
    run: [unzip("-P", "password", "aes.zip", "-d", "out")],
  },
  {
    name: "answers to the prompt rename one member and replace the next",
    files: { "dupes.zip": archive("duplicate"), item: "on disk" },
    run: [{ ...unzip("dupes.zip"), stdin: "r\nrenamed\ny\n" }],
  },
  {
    name: "update replaces older files and adds missing ones",
    files: ages,
    run: [unzip("-u", "ages.zip")],
  },
  {
    name: "freshen replaces older files only",
    files: ages,
    run: [unzip("-f", "ages.zip")],
  },
]
