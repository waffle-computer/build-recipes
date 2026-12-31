import type { LinuxCase } from "../../../tools/acceptance/linux-cases.ts"

/** `grep` finds the first and the third line, `egrep` finds all three, `fgrep` only the first. */
export const NAME_PATTERN = "a.+c"
export const NAME_LINES = "a.+c\nabbc\nab+c\n"

const names = ["grep", "egrep", "fgrep"] as const
const LARGE_LINES = 40_000
const large = Array.from({ length: LARGE_LINES }, (_, index) => `${index} a.+c ab${index % 7}c\n`)
const encoder = new TextEncoder()

/** The regex library words a broken pattern, and glibc's words differ from musl's, so no case has one. */
export const cases: readonly LinuxCase[] = [
  {
    name: "one pattern, three answers",
    files: { lines: NAME_LINES },
    run: names.map((name) => ({ argv: [name, "-n", NAME_PATTERN, "lines"] })),
  },
  {
    name: "alternation, groups and anchors from standard input",
    run: names.map((name) => ({ argv: [name, "^(a|b)$"], stdin: "a\nb\n^(a|b)$\n" })),
  },
  {
    name: "a later option overrules the name",
    files: { lines: NAME_LINES },
    run: [
      { argv: ["egrep", "-F", NAME_PATTERN, "lines"] },
      { argv: ["egrep", "-G", NAME_PATTERN, "lines"] },
      { argv: ["fgrep", "-E", NAME_PATTERN, "lines"] },
      { argv: ["fgrep", "-G", NAME_PATTERN, "lines"] },
    ],
  },
  {
    name: "patterns from a file",
    files: { lines: NAME_LINES, patterns: "b{2}\n.+\n" },
    run: names.map((name) => ({ argv: [name, "-o", "-f", "patterns", "lines"] })),
  },
  {
    name: "no match, a missing file, no pattern and the version",
    files: { lines: NAME_LINES },
    run: (["egrep", "fgrep", "rgrep"] as const).flatMap((name) => [
      { argv: [name, "absent", "lines"] },
      { argv: [name, "abbc", "missing", "lines"] },
      { argv: [name] },
      { argv: [name, "-V"] },
    ]),
  },
  {
    name: "binary input",
    files: { blob: encoder.encode("a.+c\0\x01\nabbc\0\n") },
    run: names.flatMap((name) => [
      { argv: [name, NAME_PATTERN, "blob"] },
      { argv: [name, "-a", "-c", NAME_PATTERN, "blob"] },
    ]),
  },
  {
    name: "large input",
    files: { large: large.join("") },
    run: [
      { argv: ["egrep", "ab(3|5)c$", "large"] },
      { argv: ["fgrep", "99 a.+c", "large"] },
      { argv: ["fgrep", "-c", "ab(3|5)c", "large"] },
    ],
  },
  {
    name: "odd file names",
    files: { "-v": NAME_LINES, "two words\nand a line": NAME_LINES },
    run: [
      { argv: ["egrep", "-H", "b{2}", "--", "-v", "two words\nand a line"] },
      { argv: ["fgrep", "-l", "--null", ".+", "--", "-v", "two words\nand a line"] },
    ],
  },
  {
    name: "rgrep reads folders and follows links as grep -R does",
    files: {
      "tree/deep/er/lines": NAME_LINES,
      "tree/deep/other": "nothing\n",
      "links/there": { link: "../tree/deep/er/lines" },
    },
    run: (["tree", "links"] as const).flatMap((folder) => [
      { argv: ["rgrep", NAME_PATTERN, folder] },
      { argv: ["grep", "-R", NAME_PATTERN, folder] },
      { argv: ["grep", "-r", NAME_PATTERN, folder] },
    ]),
  },
]
