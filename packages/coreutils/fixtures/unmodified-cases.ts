export interface UnmodifiedCase {
  readonly argv: readonly [string, ...string[]]
  readonly stdin?: string | Uint8Array
  /** Descriptors that are closed before the command starts. */
  readonly closed?: readonly number[]
  /** What differs from the same uutils on Linux. */
  readonly inWaffle?: {
    readonly status?: number
    readonly stderr?: string
    readonly changed?: Readonly<Record<string, string>>
  }
}

const STDOUT = 1
const STDERR = 2

export const EntryKind = { FILE: "file", DIRECTORY: "directory", LINK: "link" } as const

export type FixtureEntry =
  | { readonly kind: typeof EntryKind.FILE; readonly text: string; readonly mode: number }
  | { readonly kind: typeof EntryKind.DIRECTORY; readonly mode: number }
  | { readonly kind: typeof EntryKind.LINK; readonly target: string }

const file = (text: string, mode = 0o644): FixtureEntry => ({ kind: EntryKind.FILE, text, mode })
const directory = (mode = 0o755): FixtureEntry => ({ kind: EntryKind.DIRECTORY, mode })
const link = (target: string): FixtureEntry => ({ kind: EntryKind.LINK, target })

const LONG_LINES = Array.from({ length: 5000 }, (_, index) => `line ${index}\n`).join("")

/** Every case starts in a folder with exactly these entries, each after its parent. */
export const fixtureTree: Readonly<Record<string, FixtureEntry>> = {
  "a b.txt": file("with space\n"),
  "-dash": file("leading dash\n"),
  dangling: link("nowhere"),
  "denied.txt": file("secret\n", 0o000),
  dir: directory(),
  "dir/inner.txt": file("inner\n"),
  "dir/sub": directory(),
  dirlink: link("dir"),
  empty: directory(),
  "empty.txt": file(""),
  "left.txt": file("a\nb\nd\n"),
  "lines.txt": file("one\ntwo\nthree\n"),
  link: link("lines.txt"),
  locked: directory(0o555),
  "long.txt": file(LONG_LINES),
  loop: link("loop"),
  nested: directory(),
  "nested/one": directory(),
  "nested/one/two": directory(),
  "open-end.txt": file("no\nnewline"),
  "readonly.txt": file("keep\n", 0o444),
  "right.txt": file("b\nc\nd\n"),
  "tabs.txt": file("1\t2\n3\t4\n"),
  "unsorted.txt": file("b\na\n"),
}

const LONG_NAME = "n".repeat(256)

/** Among them bytes over 127, which are no text. */
const EVERY_BYTE = Uint8Array.from({ length: 256 }, (_, index) => index)

/** A failed write is reported, as GNU does. uutils for Unix says nothing. */
const CLOSED_STDOUT: UnmodifiedCase["inWaffle"] = {
  status: 1,
  stderr: `tee: "'standard output'": Bad file descriptor\n`,
}

/** Refused, because uutils would take blocks of 512 bytes. */
const NO_BLOCKS: UnmodifiedCase["inWaffle"] = {
  status: 1,
  stderr: "truncate: --io-blocks is not supported\n",
  changed: {},
}

export const unmodifiedCases: readonly UnmodifiedCase[] = [
  { argv: ["tee"], stdin: "to stdout\n" },
  { argv: ["tee", "out", "second"], stdin: EVERY_BYTE },
  { argv: ["tee", "out"], stdin: "" },
  { argv: ["tee", "lines.txt"], stdin: "new\n" },
  { argv: ["tee", "-a", "lines.txt", "a b.txt"], stdin: "more\n" },
  { argv: ["tee", "--append", "link"], stdin: "through a link\n" },
  { argv: ["tee", "out", "second"], stdin: LONG_LINES },
  { argv: ["tee", "-"], stdin: "a file named dash\n" },
  { argv: ["tee", "--", "-a"], stdin: "after --\n" },
  { argv: ["tee", "missing/out", "out"], stdin: "goes on\n" },
  { argv: ["tee", "dir", "out"], stdin: "goes on\n" },
  { argv: ["tee", "readonly.txt", "out"], stdin: "goes on\n" },
  { argv: ["tee", "locked/new", "out"], stdin: "goes on\n" },
  { argv: ["tee", "loop"], stdin: "x\n", inWaffle: { stderr: "tee: loop: Symbolic link loop\n" } },
  {
    argv: ["tee", LONG_NAME],
    stdin: "x\n",
    inWaffle: { stderr: `tee: ${LONG_NAME}: Filename too long\n` },
  },
  { argv: ["tee", "out"], stdin: "once\n", closed: [STDOUT], inWaffle: CLOSED_STDOUT },
  {
    argv: ["tee", "--output-error=warn", "out"],
    stdin: "once\n",
    closed: [STDOUT],
    inWaffle: CLOSED_STDOUT,
  },
  {
    argv: ["tee", "--output-error=exit", "out"],
    stdin: "once\n",
    closed: [STDOUT],
    inWaffle: CLOSED_STDOUT,
  },
  { argv: ["tee", "out", "missing/out"], stdin: "no message in out\n", closed: [STDERR] },
  { argv: ["tee", "-a", "missing/out", "lines.txt"], stdin: "more\n", closed: [STDERR] },
  {
    argv: ["tee", "out"],
    stdin: "once\n",
    closed: [STDOUT, STDERR],
    inWaffle: { status: 1 },
  },
  { argv: ["tee", "--output-error=exit", "missing/out", "out"], stdin: "x\n" },
  { argv: ["tee", "-p", "out"], stdin: "x\n" },
  { argv: ["tee", "-i", "out"], stdin: "x\n" },
  { argv: ["tee", "--output-error=other"], stdin: "x\n" },
  { argv: ["tee", "--not-an-option"], stdin: "x\n" },

  { argv: ["nproc", "--ignore=1000000"] },
  { argv: ["nproc", "--ignore=few"] },
  { argv: ["nproc", "extra"] },
  { argv: ["ln", "lines.txt", "hard"] },
  { argv: ["ln", "-s", "lines.txt", "soft"] },
  { argv: ["ln", "-s", "a b.txt", "soft link"] },
  { argv: ["ln", "-s", "nowhere at all", "soft"] },
  { argv: ["ln", "-s", "../lines.txt", "dir/up"] },
  { argv: ["ln", "-sf", "a b.txt", "link"] },
  { argv: ["ln", "-sfn", "empty", "dirlink"] },
  { argv: ["ln", "-sfT", "empty", "dirlink"] },
  { argv: ["ln", "-s", "../lines.txt", "../a b.txt", "dir"] },
  { argv: ["ln", "-s", "-t", "empty", "../lines.txt"] },
  { argv: ["ln", "-sr", "lines.txt", "dir/relative"] },
  { argv: ["ln", "-sv", "lines.txt", "soft"] },
  { argv: ["ln", "-sb", "a b.txt", "link"] },
  { argv: ["ln", "-f", "lines.txt", "a b.txt"] },
  { argv: ["ln", "-L", "link", "hard-to-file"] },
  { argv: ["ln", "-s", "lines.txt", "link"] },
  { argv: ["ln", "lines.txt", "a b.txt"] },
  { argv: ["ln", "missing", "new"] },
  { argv: ["ln", "dir", "hard-dir"] },
  { argv: ["ln", "-s", "lines.txt", "missing/new"] },
  { argv: ["ln", "-s", "../lines.txt", "locked/new"] },
  { argv: ["ln", "lines.txt", "lines.txt"] },
  { argv: ["ln", "-f", "lines.txt", "lines.txt"] },
  { argv: ["ln"] },

  { argv: ["basename", "/usr/lib/file.tar.gz"] },
  { argv: ["basename", "/usr/lib/file.tar.gz", ".gz"] },
  { argv: ["basename", "-a", "a/one", "b/two words"] },
  { argv: ["basename", "-s", ".c", "x/a.c", "b.c", ".c"] },
  { argv: ["basename", "-z", "a/b"] },
  { argv: ["basename", "/"] },
  { argv: ["basename", "//"] },
  { argv: ["basename", "dir///"] },
  { argv: ["basename", ""] },
  { argv: ["basename", "--", "-x"] },
  { argv: ["basename"] },
  { argv: ["basename", "a", "b", "c"] },

  { argv: ["dirname", "/usr/lib/file"] },
  { argv: ["dirname", "file", "dir/", "/", "//a//b//", "a/b c/d", ""] },
  { argv: ["dirname", "-z", "a/b", "c/d"] },
  { argv: ["dirname", "dir/ä/file"] },
  { argv: ["dirname"] },

  { argv: ["readlink", "link"] },
  { argv: ["readlink", "-n", "link"] },
  { argv: ["readlink", "-z", "link", "dirlink"] },
  { argv: ["readlink", "dangling"] },
  { argv: ["readlink", "lines.txt"] },
  { argv: ["readlink", "-v", "lines.txt"] },
  { argv: ["readlink", "-v", "missing"] },
  { argv: ["readlink", "-f", "dirlink/inner.txt"] },
  { argv: ["readlink", "-f", "dangling"] },
  { argv: ["readlink", "-e", "dangling"] },
  { argv: ["readlink", "-m", "no/such/../path"] },
  { argv: ["readlink", "-f", "no/such/path"] },
  { argv: ["readlink", "-f", "loop"] },
  { argv: ["readlink", "-f", "a b.txt"] },
  { argv: ["readlink"] },

  { argv: ["realpath", "dirlink/inner.txt", "a b.txt"] },
  { argv: ["realpath", "-s", "dirlink/inner.txt"] },
  { argv: ["realpath", "."] },
  { argv: ["realpath", "dir/../dirlink/.."] },
  { argv: ["realpath", "new"] },
  { argv: ["realpath", "-e", "new"] },
  { argv: ["realpath", "-m", "no/such/path"] },
  { argv: ["realpath", "no/such/path"] },
  { argv: ["realpath", "-q", "no/such/path"] },
  { argv: ["realpath", "loop"] },
  { argv: ["realpath", "--relative-to=dir", "lines.txt"] },
  { argv: ["realpath", "--relative-base=dir", "dir/inner.txt", "lines.txt"] },
  { argv: ["realpath", "-z", "dir"] },
  { argv: ["realpath", ""] },
  { argv: ["realpath"] },

  { argv: ["rmdir", "empty"] },
  { argv: ["rmdir", "empty/"] },
  { argv: ["rmdir", "-p", "nested/one/two"] },
  { argv: ["rmdir", "-v", "empty"] },
  { argv: ["rmdir", "dir"] },
  { argv: ["rmdir", "--ignore-fail-on-non-empty", "dir"] },
  { argv: ["rmdir", "lines.txt"] },
  { argv: ["rmdir", "missing", "empty"] },
  { argv: ["rmdir", "dirlink"] },
  {
    argv: ["rmdir", "dirlink/"],
    inWaffle: { stderr: "rmdir: failed to remove 'dirlink/': Not a directory\n" },
  },
  { argv: ["rmdir", "-p", "dir/sub"] },
  { argv: ["rmdir"] },

  { argv: ["truncate", "-s", "3", "lines.txt"] },
  { argv: ["truncate", "-s", "10", "new"] },
  { argv: ["truncate", "-s", "+2", "lines.txt"] },
  { argv: ["truncate", "-s", "-4", "lines.txt"] },
  { argv: ["truncate", "-s", "<4", "lines.txt", "empty.txt"] },
  { argv: ["truncate", "-s", ">20", "lines.txt"] },
  { argv: ["truncate", "-s", "%8", "lines.txt"] },
  { argv: ["truncate", "-s", "1K", "link"] },
  { argv: ["truncate", "-c", "-s", "5", "missing"] },
  { argv: ["truncate", "-o", "-s", "1", "new"], inWaffle: NO_BLOCKS },
  { argv: ["truncate", "--io-blocks", "--size=+1", "lines.txt"], inWaffle: NO_BLOCKS },
  { argv: ["truncate", "-r", "lines.txt", "a b.txt"] },
  { argv: ["truncate", "-r", "missing", "a b.txt"] },
  { argv: ["truncate", "-s", "x", "lines.txt"] },
  { argv: ["truncate", "-s", "0", "readonly.txt"] },
  { argv: ["truncate", "-s", "0", "dir"] },
  { argv: ["truncate", "-s", "0", "missing/new"] },
  { argv: ["truncate", "-s", "0"] },
  { argv: ["truncate", "lines.txt"] },

  { argv: ["tac", "lines.txt"] },
  { argv: ["tac"], stdin: "1\n2\n3\n" },
  { argv: ["tac", "-", "lines.txt"], stdin: "in\n" },
  { argv: ["tac", "open-end.txt"] },
  { argv: ["tac", "empty.txt"] },
  { argv: ["tac", "long.txt"] },
  { argv: ["tac", "-s", " "], stdin: "a b c" },
  { argv: ["tac", "-b", "-s", "-"], stdin: "a-b-c" },
  { argv: ["tac", "-r", "-s", "[0-9]"], stdin: "a1b2c3" },
  { argv: ["tac"], stdin: EVERY_BYTE },
  { argv: ["tac", "missing", "lines.txt"] },
  { argv: ["tac", "dir"] },
  { argv: ["tac", "denied.txt"] },
  { argv: ["tac", "-r", "-s", "["], stdin: "x" },

  { argv: ["paste", "left.txt", "right.txt"] },
  { argv: ["paste", "-d", ",", "left.txt", "lines.txt", "open-end.txt"] },
  { argv: ["paste", "-d", ",;", "left.txt", "right.txt", "lines.txt"] },
  { argv: ["paste", "-s", "left.txt", "right.txt"] },
  { argv: ["paste", "-sd", "+", "-"], stdin: "1\n2\n3\n" },
  { argv: ["paste", "-", "-"], stdin: "1\n2\n3\n" },
  { argv: ["paste", "-d", "\\n\\t", "left.txt", "right.txt", "left.txt"] },
  { argv: ["paste", "-d", "\\0", "left.txt", "right.txt"] },
  { argv: ["paste", "-z", "left.txt", "right.txt"] },
  { argv: ["paste", "left.txt", "missing"] },
  { argv: ["paste", "dir"] },
  { argv: ["paste", "-d", "\\", "left.txt"] },

  { argv: ["comm", "left.txt", "right.txt"] },
  { argv: ["comm", "-12", "left.txt", "right.txt"] },
  { argv: ["comm", "-3", "left.txt", "right.txt"] },
  { argv: ["comm", "-13", "left.txt", "-"], stdin: "b\nz\n" },
  { argv: ["comm", "--output-delimiter=|", "left.txt", "right.txt"] },
  { argv: ["comm", "--total", "left.txt", "right.txt"] },
  { argv: ["comm", "-z", "left.txt", "right.txt"] },
  { argv: ["comm", "unsorted.txt", "left.txt"] },
  { argv: ["comm", "--nocheck-order", "unsorted.txt", "left.txt"] },
  { argv: ["comm", "--check-order", "left.txt", "unsorted.txt"] },
  { argv: ["comm", "missing", "left.txt"] },
  { argv: ["comm", "left.txt", "dir"] },
  { argv: ["comm", "left.txt"] },

  { argv: ["od", "lines.txt"] },
  { argv: ["od", "-c", "tabs.txt"] },
  { argv: ["od", "-An", "-tx1", "a b.txt"] },
  { argv: ["od", "-A", "x", "-t", "x1z", "-v", "lines.txt"] },
  { argv: ["od", "-An", "-tu8", "-N8"], stdin: "abcdefghij" },
  { argv: ["od", "-tf4", "-tf8"], stdin: "abcdefgh" },
  { argv: ["od", "-tx2", "--endian=big"], stdin: "abcd" },
  { argv: ["od", "-j", "4", "-N", "3", "-c", "lines.txt"] },
  { argv: ["od", "-c", "lines.txt", "a b.txt"] },
  { argv: ["od", "-x"], stdin: "\0".repeat(64) },
  { argv: ["od", "-S", "3"], stdin: "\0abc\0de\0fghi\0" },
  { argv: ["od", "-w8", "-tx1", "lines.txt"] },
  { argv: ["od", "-An", "-tx1"], stdin: EVERY_BYTE },
  { argv: ["od", "-c", "missing", "a b.txt"] },
  { argv: ["od", "-c", "dir"] },
  { argv: ["od", "-t", "q9", "lines.txt"] },
  { argv: ["od", "-j", "100", "lines.txt"] },

  { argv: ["base64", "lines.txt"] },
  { argv: ["base64"], stdin: "stdin" },
  { argv: ["base64"], stdin: EVERY_BYTE },
  { argv: ["base64", "long.txt"] },
  { argv: ["base64", "-w", "0", "long.txt"] },
  { argv: ["base64", "-w", "10", "lines.txt"] },
  { argv: ["base64", "-d"], stdin: "b25lCnR3bwo=\n" },
  { argv: ["base64", "--decode"], stdin: "AAECAwT/\n" },
  { argv: ["base64", "-d"], stdin: "b25l*CnR3bwo=" },
  { argv: ["base64", "-di"], stdin: "b25l*CnR3bwo=" },
  { argv: ["base64", "-d"], stdin: "b25lC" },
  { argv: ["base64", "empty.txt"] },
  { argv: ["base64", "missing"] },
  { argv: ["base64", "dir"] },
  { argv: ["base64", "-w", "x"], stdin: "" },
  { argv: ["base64", "left.txt", "right.txt"] },
]
