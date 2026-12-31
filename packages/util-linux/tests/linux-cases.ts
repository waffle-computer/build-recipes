import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"

const UTF8 = { LC_ALL: "C.UTF-8" } as const
const LARGE_ROWS = 5_000
const LONG_LINE = 300_000
const MANY_COLUMNS = 1_500

const encoder = new TextEncoder()
const bytes = (...values: readonly number[]) => new Uint8Array(values)

const words = Array.from({ length: 40 }, (_, index) => `word${index * index}\n`).join("")
const people = "id name city\n1 Ada London\n22 Grace NewYork\n333 Edsger Rotterdam\n"
const processes =
  "1 0 init /sbin/init\n2 1 login login -- user\n3 2 bash -bash\n7 2 vi vi notes\n4 1 cron crond -f\n"
const wide =
  "alpha 100 The first description goes on for quite a while without saying much\n" +
  "beta 2 Short\n" +
  "gamma 30 Another description that a narrow terminal has no room for at all\n"
const scripts =
  "naïve café\n日本語 テキスト\nплюс минус\ne\u0301 combining\n한국어 말\nplain text\n"
const awkward = 'quote" back\\slash\ntab\u0001 bell\u0007\nsnow☃ 日本\n'
const large = Array.from(
  { length: LARGE_ROWS },
  (_, row) => `${row} ${"x".repeat(row % 37)}y ${(row * 7919) % 104729}\n`,
).join("")
const everyByte = Uint8Array.from({ length: 256 }, (_, value) => value)
const notUtf8 = bytes(0x61, 0xff, 0x20, 0x62, 0x0a, 0xc3, 0x20, 0xe2, 0x82, 0x0a, 0x6f, 0x6b, 0x0a)

const TABLE_COLUMNS = ["-N", "NAME,COUNT,TEXT", "-l", "3"] as const
const TREE_COLUMNS = ["-N", "PID,PPID,NAME,COMMAND", "-l", "4"] as const
const TREE = ["-r", "NAME", "-i", "PID", "-p", "PPID", "-O", "NAME,PID,COMMAND", "-H", "PPID"]

function column(args: readonly string[], options: Omit<LinuxCommand, "argv"> = {}): LinuxCommand {
  return { argv: ["column", ...args], ...options }
}

function rev(args: readonly string[], options: Omit<LinuxCommand, "argv"> = {}): LinuxCommand {
  return { argv: ["rev", ...args], ...options }
}

const columnCases: readonly LinuxCase[] = [
  {
    name: "column fills columns and rows of the given width",
    files: { words },
    run: [
      column(["words"]),
      column(["-c", "40", "words"]),
      column(["-x", "-c", "40", "words"]),
      column(["-S", "3", "-c", "40", "words"]),
      column(["-x", "-S", "1", "-c", "100", "words"]),
      column(["-c", "3", "words"]),
      column(["-c", "unlimited", "words"]),
    ],
  },
  {
    name: "column takes the width from COLUMNS",
    files: { words, wide },
    run: [
      column(["words"], { env: { COLUMNS: "30" } }),
      column(["words"], { env: { COLUMNS: "200" } }),
      column(["words"], { env: { COLUMNS: "none" } }),
      column(["-c", "50", "words"], { env: { COLUMNS: "200" } }),
      column(["-t", ...TABLE_COLUMNS, "-T", "TEXT", "wide"], { env: { COLUMNS: "36" } }),
      column(["-t", ...TABLE_COLUMNS, "-W", "TEXT", "wide"], { env: { COLUMNS: "36" } }),
      column(["-t", ...TABLE_COLUMNS, "-W", "TEXT", "wide"], { env: { COLUMNS: "200" } }),
    ],
  },
  {
    name: "column makes tables",
    files: { people, "people.csv": "id,name,,city\n1,Ada,,London\n22,Grace Hopper,x,\n,,,\n" },
    run: [
      column(["-t", "people"]),
      column(["--table", "--output-separator", " | ", "people"]),
      column(["-t", "-s", ",", "people.csv"]),
      column(["-t", "-s", ",r", "-o", "", "people.csv"]),
      column(["-t"], { stdin: "a\tb  c\n  d e\n\nf" }),
      column(["-t", "-L"], { stdin: "a b\n\nc d\n" }),
      column(["-t", "people", "people"]),
      column(["-tK", "people"]),
      column(["-t", "-l", "2", "people"]),
    ],
  },
  {
    name: "column names, hides, orders and aligns columns",
    files: { people, wide },
    run: [
      column(["-t", "-N", "A,B,C", "people"]),
      column(["-t", "-d", "-N", "A,B,C", "people"]),
      column(["-t", "-N", "A,B,C", "-H", "B", "-R", "1,C", "people"]),
      column(["-t", "-N", "A,B", "-H", "-", "people"]),
      column(["-t", "-N", "A,B,C", "-O", "C,A", "people"]),
      column(["-t", "-R", "-1", "people"]),
      column(["-t", "-m", "-c", "60", "-R", "2-3", "people"]),
      column(["-t", ...TABLE_COLUMNS, "-E", "TEXT", "-c", "40", "wide"]),
      column(["-t", "-C", "name=A,width=6,right", "-C", "name=B,trunc", "-C", "name=C", "people"]),
      column(["-t", "-W", "2", "--wrap-separator", "|", "-s", ":"], {
        stdin: "a:b|c|d:e\nf:g:h\n",
      }),
    ],
  },
  {
    name: "column writes JSON",
    files: { people, awkward },
    run: [
      column(["-J", "-n", "people", "-N", "id,name,city", "people"]),
      column(["-J", "-N", "first,second", "awkward"], { env: UTF8 }),
      column(["-J", "-N", "first,second", "awkward"]),
      column(["-J", "-C", "name=id,json=number", "-C", "name=name", "-C", "name=city"], {
        stdin: "1 Ada London\n2 Grace\n",
      }),
      column(["-JK", "people"], { env: { LIBSMARTCOLS_JSON: "lines" } }),
      column(["-JK", "people"], { env: { LIBSMARTCOLS_JSON: "compact" } }),
      column(["-J", "people"]),
      column(["-J", "-N", "id", "people"]),
    ],
  },
  {
    name: "column draws trees",
    files: { processes, loop: "1 2 a x\n2 1 b y\n3 3 c z\n" },
    run: [
      column(["-t", ...TREE_COLUMNS, ...TREE, "processes"]),
      column(["-t", ...TREE_COLUMNS, ...TREE, "processes"], { env: UTF8 }),
      column(["-J", ...TREE_COLUMNS, ...TREE, "processes"]),
      column(["-t", ...TREE_COLUMNS, ...TREE, "loop"]),
      column(["-t", ...TREE_COLUMNS, "-r", "NAME", "processes"]),
      column(["-t", ...TREE_COLUMNS, "-r", "NAME", "-i", "PID", "processes"]),
    ],
  },
  {
    name: "column measures wide and combining characters",
    files: { scripts },
    run: [
      column(["-t", "scripts"], { env: UTF8 }),
      column(["-t", "-o", "│", "scripts"], { env: UTF8 }),
      column(["-c", "40", "scripts"], { env: UTF8 }),
      column(["-t", "-s", "本é", "scripts"], { env: UTF8 }),
      column(["-t", "-N", "名,B", "-T", "名", "-c", "9", "scripts"], { env: UTF8 }),
      column(["-t", "-N", "A,B", "-W", "B", "-c", "14", "scripts"], { env: UTF8 }),
      column(["-t", "scripts"]),
      column(["-c", "60", "scripts"]),
    ],
  },
  {
    name: "column writes bytes that are no text as escapes",
    files: { "not-utf8": notUtf8, "every-byte": everyByte },
    run: [
      column(["-t", "not-utf8"], { env: UTF8 }),
      column(["-c", "40", "not-utf8"], { env: UTF8 }),
      column(["-t", "not-utf8"]),
      column(["-t", "every-byte"], { env: UTF8 }),
      column(["-J", "-N", "a,b,c,d,e", "-l", "5", "every-byte"], { env: UTF8 }),
    ],
  },
  {
    name: "column leaves the colors of its input out of the width",
    run: [
      column(["-c", "40"], {
        stdin: "\u001b[31mred\u001b[0m\nplain\n\u001b[1;32mgreen\u001b[0m\n",
      }),
      column(["-t"], { stdin: "\u001b[31mred\u001b[0m 1\nplain 2\n" }),
    ],
  },
  {
    name: "column handles much input",
    files: { large, long: `${"a".repeat(LONG_LINE)} b\nc ${"日".repeat(LONG_LINE / 10)}\n` },
    run: [
      column(["-t", "large"]),
      column(["-c", "132", "large"]),
      column(["-J", "-N", "a,b,c", "large"]),
      column(["-t", "long"], { env: UTF8 }),
      column(["-t"], { stdin: `${"cell ".repeat(MANY_COLUMNS)}\n${"x ".repeat(MANY_COLUMNS)}\n` }),
    ],
  },
  {
    name: "column with nothing to print",
    files: { empty: "", blank: "\n \n\t\n" },
    run: [
      column([]),
      column(["-t", "empty"]),
      column(["-J", "-N", "a", "empty"]),
      column(["blank"]),
      column(["-L", "blank"]),
      column(["-t", "-N", "A,B", "empty"]),
    ],
  },
  {
    name: "column names the file or the option that is wrong",
    files: { people, "folder/file": "x\n", secret: { text: "x\n", mode: 0o000 } },
    run: [
      column(["-t", "missing", "people"]),
      column(["-t", "secret"]),
      column(["folder"]),
      column(["-c", "wide", "people"]),
      column(["-c", "-4", "people"]),
      column(["-S", "", "people"]),
      column(["-l", "0", "people"]),
      column(["-t", "-H", "NOPE", "people"]),
      column(["-t", "-O", "9", "people"]),
      column(["-t", "-x", "people"]),
      column(["-t", "-K", "-N", "A", "people"]),
      column(["-N", "A", "people"]),
      column(["--color=perhaps", "people"]),
    ],
  },
]

const revCases: readonly LinuxCase[] = [
  {
    name: "rev reverses each line",
    files: { words, people },
    run: [
      rev(["words", "people"]),
      rev([], { stdin: "abc\n\n12 3\nno newline" }),
      rev(["-0"], { stdin: "ab\0c\nd\0ef" }),
      rev(["--zero", "words"]),
      rev([]),
    ],
  },
  {
    name: "rev keeps characters whole",
    files: { scripts, "every-byte": everyByte.subarray(0, 0x80) },
    run: [
      rev(["scripts"], { env: UTF8 }),
      rev(["-0", "scripts"], { env: UTF8 }),
      rev(["every-byte"]),
      rev([], { stdin: "👩‍💻 🇮🇱 a\n", env: UTF8 }),
    ],
  },
  {
    name: "rev handles much input",
    files: { large, long: `${"ab".repeat(LONG_LINE)}日\n${"語".repeat(LONG_LINE)}` },
    run: [rev(["large"]), rev(["long"], { env: UTF8 }), rev(["-0", "large"], { env: UTF8 })],
  },
  {
    name: "rev names the file that is wrong and goes on",
    files: { people, "folder/file": "x\n", secret: { text: "x\n", mode: 0o000 } },
    run: [rev(["missing", "people", "secret"]), rev(["people", "folder"])],
  },
]

const sharedCases: readonly LinuxCase[] = [
  {
    name: "file names that need care",
    files: {
      "two words": "ab cd\n",
      "line\nbreak": "ef gh\n",
      "-t": "ij kl\n",
      ünï: "mn op\n",
      link: { link: "two words" },
      "read-only": { text: encoder.encode("qr st\n"), mode: 0o444 },
    },
    run: [
      column(["-t", "two words", "line\nbreak", "ünï", "link", "read-only", "--", "-t"]),
      rev(["two words", "line\nbreak", "ünï", "link", "read-only", "--", "-t"]),
      column(["no\nfile", "ünï "]),
      rev(["no\nfile", "ünï "]),
    ],
  },
  {
    name: "help and version",
    run: [column(["--help"]), column(["-V"]), rev(["-h"]), rev(["--version"])],
  },
]

/**
 * An unknown option isn't here: the C library writes that message, and musl words it differently
 * from glibc. `tools/browser/util-linux-acceptance.ts` has it.
 */
export const cases: readonly LinuxCase[] = columnCases.concat(revCases, sharedCases)
