export interface UnmodifiedCase {
  readonly argv: readonly [string, ...string[]]
  readonly stdin?: string
  readonly closedStdout?: boolean
  /** What differs from the same uutils on Linux. */
  readonly inWaffle?: { readonly status?: number; readonly stderr?: string }
}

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

/** A failed write is reported, as GNU does. uutils for Unix says nothing. */
const CLOSED_STDOUT: UnmodifiedCase["inWaffle"] = {
  status: 1,
  stderr: `tee: "'standard output'": Bad file descriptor\n`,
}

export const unmodifiedCases: readonly UnmodifiedCase[] = [
  { argv: ["tee"], stdin: "to stdout\n" },
  { argv: ["tee", "out", "second"], stdin: "\0\x01\r\n\x7f" },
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
  { argv: ["tee", "out"], stdin: "once\n", closedStdout: true, inWaffle: CLOSED_STDOUT },
  {
    argv: ["tee", "--output-error=warn", "out"],
    stdin: "once\n",
    closedStdout: true,
    inWaffle: CLOSED_STDOUT,
  },
  { argv: ["tee", "--output-error=exit", "missing/out", "out"], stdin: "x\n" },
  { argv: ["tee", "-p", "out"], stdin: "x\n" },
  { argv: ["tee", "-i", "out"], stdin: "x\n" },
  { argv: ["tee", "--output-error=other"], stdin: "x\n" },
  { argv: ["tee", "--not-an-option"], stdin: "x\n" },
]
