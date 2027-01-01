import type { LinuxCase } from "../../../tools/acceptance/linux-cases.ts"
import {
  bytesOf,
  COMPRESSED_LETTERS,
  join,
  lines,
  LZH_OF_ONE_BYTE,
  LZH_OF_TWO_BYTES,
  member,
  noise,
  PACKED_BANANA,
  ZIPPED_LOREM,
} from "./fixtures.ts"

const TEXT = "waffles with syrup\n"
const TEXT_GZ = member(TEXT)
const OLD_TIME = 1_000_000_000
const NAMED = member("named\n", { name: "first-name", time: OLD_TIME })
const TWO_MEMBERS = join(member("first\n"), member("second\n"))
const LARGE = lines(60_000)
const NOISE = noise(300_000)
/** More than the 32 KiB that gzip reads at once. */
const LONG_PLAIN = lines(2_000)

/** Names, times, rights and files that gzip replaces. */
const files: LinuxCase[] = [
  {
    name: "a file is replaced, and keeps its time and rights",
    files: {
      "a.txt": TEXT,
      private: { text: TEXT, mode: 0o600 },
      run: { text: TEXT, mode: 0o755 },
    },
    run: [{ argv: ["gzip", "a.txt", "private", "run"] }],
  },
  {
    name: "a file comes back with the same bytes, time and rights",
    files: { "a.txt": TEXT, run: { text: NOISE, mode: 0o750 } },
    run: [{ argv: ["gzip", "a.txt", "run"] }, { argv: ["gunzip", "a.txt.gz", "run"] }],
  },
  {
    name: "-k keeps the input",
    files: { "a.txt": TEXT, "b.gz": TEXT_GZ },
    run: [{ argv: ["gzip", "-k", "a.txt"] }, { argv: ["gzip", "-dk", "b.gz"] }],
  },
  {
    name: "-c writes to the output and keeps the input",
    files: { "a.txt": TEXT, "b.gz": TEXT_GZ },
    run: [
      { argv: ["gzip", "-c", "a.txt"] },
      { argv: ["gzip", "-cn", "a.txt"] },
      { argv: ["gzip", "-dc", "b.gz"] },
      { argv: ["gzip", "-dc", "b"] },
    ],
  },
  {
    name: "-N takes name and time from the file, and nothing else does",
    files: { "one.gz": NAMED, "two.gz": NAMED, "three.gz": NAMED },
    run: [
      { argv: ["gzip", "-dN", "one.gz"] },
      { argv: ["gzip", "-d", "two.gz"] },
      { argv: ["gzip", "-dn", "three.gz"] },
    ],
  },
  {
    name: "a stored name can't leave the folder",
    files: { "a.gz": member(TEXT, { name: "../../outside" }) },
    run: [{ argv: ["gzip", "-dNv", "a.gz"] }],
  },
  {
    name: "-n stores neither name nor time",
    files: { "a.txt": TEXT },
    run: [{ argv: ["gzip", "-n", "a.txt"] }],
  },
  {
    name: "a file that exists stays, but not with -f",
    files: { "a.txt": TEXT, "a.txt.gz": "old\n", "b.gz": TEXT_GZ, b: "old\n" },
    run: [
      { argv: ["gzip", "a.txt"] },
      { argv: ["gunzip", "b.gz"] },
      { argv: ["gzip", "-f", "a.txt"] },
      { argv: ["gunzip", "-f", "b.gz"] },
    ],
  },
  {
    name: "a question about a file that exists is answered with yes and no",
    files: { "b.gz": TEXT_GZ, b: "old\n", "c.gz": TEXT_GZ, c: "old\n" },
    run: [
      { argv: ["gzip", "---presume-input-tty", "-d", "b.gz"], stdin: "n\n" },
      { argv: ["gzip", "---presume-input-tty", "-d", "c.gz"], stdin: "y\n" },
    ],
  },
  {
    name: "a link is followed only with -c or -f",
    files: { "a.txt": TEXT, link: { link: "a.txt" } },
    run: [{ argv: ["gzip", "-c", "link"] }, { argv: ["gzip", "-f", "link"] }],
  },
  {
    name: "a folder, a lost file and a file without rights are named, and the others are done",
    files: { "folder/a": TEXT, b: TEXT, locked: { text: TEXT, mode: 0o000 } },
    run: [{ argv: ["gzip", "folder", "lost", "locked", "b"] }],
  },
  {
    name: "a file that can't be written is still replaced",
    files: { a: { text: TEXT, mode: 0o444 } },
    run: [{ argv: ["gzip", "a"] }, { argv: ["gunzip", "a"] }],
  },
  {
    name: "files with special rights are left alone",
    files: {
      setuid: { text: TEXT, mode: 0o4755 },
      setgid: { text: TEXT, mode: 0o2755 },
      sticky: { text: TEXT, mode: 0o1755 },
    },
    run: [{ argv: ["gzip", "setuid", "setgid", "sticky"] }, { argv: ["gzip", "-f", "sticky"] }],
  },
  {
    name: "-r goes through folders",
    files: {
      "tree/a": TEXT,
      "tree/deep/er/b": LONG_PLAIN,
      "tree/deep/empty": "",
    },
    run: [
      { argv: ["gzip", "-rq", "tree"] },
      { argv: ["gzip", "-rt", "tree"] },
      { argv: ["gunzip", "-r", "tree/deep"] },
    ],
  },
  {
    name: "-r goes through 50 folders in each other",
    files: { [`tree/${"d/".repeat(50)}file`]: TEXT },
    run: [{ argv: ["gzip", "-r", "tree"] }, { argv: ["gunzip", "-r", "tree"] }],
  },
  {
    name: "odd names",
    files: {
      "with space": TEXT,
      "new\nline": TEXT,
      "waffle \u{1f9c7} ü": TEXT,
      'it\'s "quoted"': TEXT,
      "-c": TEXT,
      "back\\slash": TEXT,
    },
    run: [
      {
        argv: [
          "gzip",
          "-v",
          "with space",
          "new\nline",
          "waffle \u{1f9c7} ü",
          'it\'s "quoted"',
          "back\\slash",
          "--",
          "-c",
        ],
      },
      { argv: ["gunzip", "new\nline", "waffle \u{1f9c7} ü", 'it\'s "lost"'] },
    ],
  },
  {
    name: "a name with no room for the suffix is shortened",
    files: { ["n".repeat(255)]: TEXT },
    run: [{ argv: ["gzip", "n".repeat(255)] }],
  },
  {
    name: "-S changes the suffix",
    files: { a: TEXT, "b.gz": TEXT_GZ, "c.tgz": TEXT_GZ, "d-z": TEXT_GZ, e: TEXT },
    run: [
      { argv: ["gzip", "-S", ".waffle", "a"] },
      { argv: ["gzip", "-d", "a.waffle"] },
      { argv: ["gzip", "-d", "-S", ".waffle", "a.waffle"] },
      { argv: ["gunzip", "b.gz", "c.tgz", "d-z", "e"] },
      { argv: ["gzip", "-S", "", "a"] },
      { argv: ["gzip", "-S", "x/y", "a"] },
    ],
  },
  {
    name: "a file with the suffix isn't compressed again",
    files: { "b.gz": TEXT_GZ },
    run: [{ argv: ["gzip", "b.gz"] }, { argv: ["gzip", "-v", "b.gz"] }],
  },
  {
    name: "--synchronous",
    files: { a: TEXT, "folder/b": TEXT },
    run: [{ argv: ["gzip", "--synchronous", "a", "folder/b"] }],
  },
]

/** What it writes, byte for byte. */
const compression: LinuxCase[] = ["-1", "-6", "-9"].map((level) => ({
  name: `large text and noise with ${level}`,
  files: { text: LARGE, noise: NOISE },
  run: [
    { argv: ["gzip", level, "-v", "text", "noise"] },
    { argv: ["gzip", "-lv", "text", "noise"] },
    { argv: ["zcat", "text", "noise"] },
  ],
}))

const streams: LinuxCase[] = [
  {
    name: "input to output",
    run: [
      { argv: ["gzip"], stdin: TEXT },
      { argv: ["gzip"], stdin: LARGE },
      { argv: ["gzip", "-v9"], stdin: LARGE },
      { argv: ["gzip"] },
      { argv: ["gzip", "-d"], stdin: TEXT_GZ },
      { argv: ["gunzip"], stdin: TWO_MEMBERS },
      { argv: ["zcat"], stdin: member(LARGE.slice(0, 60_000)) },
    ],
  },
  {
    name: "- is the input among files",
    files: { "a.gz": TEXT_GZ },
    run: [{ argv: ["zcat", "a.gz", "-", "a"], stdin: member("from the input\n") }],
  },
  {
    name: "-cdf passes on what isn't compressed",
    files: { plain: LONG_PLAIN },
    run: [
      { argv: ["gzip", "-cdf"], stdin: "plain\n" },
      { argv: ["gzip", "-cdf"], stdin: join(TEXT_GZ, bytesOf("plain\n")) },
      { argv: ["zcat", "-f", "plain"] },
    ],
  },
  {
    name: "an empty file",
    files: { empty: "" },
    run: [
      { argv: ["gzip", "empty"] },
      { argv: ["gzip", "-l", "empty.gz"] },
      { argv: ["gunzip", "empty.gz"] },
      { argv: ["gzip", "-d"] },
    ],
  },
  {
    name: "--rsyncable, and options from the environment",
    files: { text: LARGE },
    run: [
      { argv: ["gzip", "-c", "--rsyncable", "text"] },
      { argv: ["gzip", "-c", "text"], env: { GZIP: "-1" } },
      { argv: ["gzip", "-c", "-9", "text"], env: { GZIP: "-1 --rsyncable" } },
      { argv: ["gzip", "-t", "text"], env: { GZIP: "-d --bad name" } },
    ],
  },
]

const damage: LinuxCase[] = [
  {
    name: "several members in one file",
    files: { "a.gz": TWO_MEMBERS },
    run: [
      { argv: ["gzip", "-t", "a.gz"] },
      { argv: ["gzip", "-l", "a.gz"] },
      { argv: ["gunzip", "a.gz"] },
    ],
  },
  {
    name: "a damaged file is named, and stays",
    files: {
      "crc.gz": member(TEXT, { wrongCrc: 1 }),
      "length.gz": member(TEXT, { wrongLength: 1 }),
      "short.gz": TEXT_GZ.slice(0, -10),
      "header.gz": TEXT_GZ.slice(0, 5),
      "method.gz": join([0x1f, 0x8b, 7], TEXT_GZ.slice(3)),
      "flags.gz": join([0x1f, 0x8b, 8, 0xe0], TEXT_GZ.slice(4)),
      "block.gz": join(TEXT_GZ.slice(0, 10), [7], TEXT_GZ.slice(11)),
      "plain.gz": TEXT,
      "one.gz": new Uint8Array([0x1f]),
      "good.gz": TEXT_GZ,
    },
    run: ["crc", "length", "short", "header", "method", "flags", "block", "plain", "one"]
      .map((name) => ({ argv: ["gunzip", `${name}.gz`] as const }))
      .concat([{ argv: ["gunzip", "good.gz"] }]),
  },
  {
    name: "the good files are done beside the bad ones",
    files: { "a.gz": TEXT_GZ, "b.gz": member(TEXT, { wrongCrc: 1 }), "c.gz": TEXT_GZ },
    run: [
      { argv: ["gzip", "-tv", "a.gz", "b.gz", "c.gz"] },
      { argv: ["zcat", "a.gz", "b.gz", "c.gz"] },
      { argv: ["gunzip", "a.gz", "b.gz", "c.gz"] },
    ],
  },
  {
    name: "bytes after the last member",
    files: {
      "zeros.gz": join(TEXT_GZ, new Uint8Array(1000)),
      "rest.gz": join(TEXT_GZ, bytesOf("rest")),
      "quiet.gz": join(TEXT_GZ, bytesOf("rest")),
    },
    run: [
      { argv: ["gunzip", "zeros.gz"] },
      { argv: ["gunzip", "rest.gz"] },
      { argv: ["gunzip", "-q", "quiet.gz"] },
    ],
  },
  {
    name: "damaged input",
    run: [
      { argv: ["zcat"], stdin: TEXT_GZ.slice(0, -4) },
      { argv: ["zcat"], stdin: TEXT },
      { argv: ["gzip", "-t"], stdin: member(TEXT, { wrongCrc: 1 }) },
    ],
  },
]

const reports: LinuxCase[] = [
  {
    name: "-l and -v",
    files: {
      "a.gz": TEXT_GZ,
      "b.gz": NAMED,
      "c.gz": join(NAMED, TEXT_GZ),
      text: LONG_PLAIN,
      plain: TEXT,
    },
    run: [
      { argv: ["gzip", "-v", "text"] },
      { argv: ["gzip", "-l", "a.gz", "b.gz", "c.gz", "text.gz"] },
      { argv: ["gzip", "-lv", "b.gz", "text.gz"] },
      { argv: ["gzip", "-lN", "b.gz"] },
      { argv: ["gzip", "-lq", "b.gz"] },
      { argv: ["gzip", "-l", "plain"] },
      { argv: ["gzip", "-l"], stdin: NAMED },
      { argv: ["gunzip", "-v", "text"] },
    ],
  },
  {
    name: "help, version and wrong options under each name",
    run: ["gzip", "gunzip", "zcat"].flatMap((name) =>
      ["--help", "--version", "--license", "--wrong", "-b", "-bx", "-Z", "-a"].map((option) => ({
        argv: [name, option] as const,
        stdin: TEXT_GZ,
      })),
    ),
  },
  {
    name: "compressed data doesn't go to or come from a terminal",
    run: [
      { argv: ["gzip", "---presume-input-tty"], stdin: TEXT },
      { argv: ["gunzip", "---presume-input-tty"], stdin: TEXT_GZ },
    ],
  },
]

const otherFormats: LinuxCase[] = [
  {
    name: "pack, compress, lzh and zip",
    files: {
      "banana.z": PACKED_BANANA,
      "letters.Z": COMPRESSED_LETTERS,
      "two.lzh.gz": LZH_OF_TWO_BYTES,
      "one.lzh.gz": LZH_OF_ONE_BYTE,
      "lorem.zip": ZIPPED_LOREM,
    },
    run: [
      { argv: ["zcat", "banana.z", "letters", "two.lzh.gz", "one.lzh.gz", "lorem.zip"] },
      { argv: ["gzip", "-l", "banana.z", "letters.Z"] },
      { argv: ["gunzip", "banana.z", "letters.Z", "two.lzh", "lorem.zip"] },
      { argv: ["gunzip", "-S", ".zip", "lorem.zip"] },
    ],
  },
]

export const cases: readonly LinuxCase[] = files.concat(
  compression,
  streams,
  damage,
  reports,
  otherFormats,
)
