import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"

const command = (...args: string[]): LinuxCommand => ({ argv: ["grep", ...args] })
const utf8 = (...args: string[]): LinuxCommand => ({
  ...command(...args),
  env: { LC_ALL: "C.UTF-8" },
})
const lines = "one\nhit: 17\ntwo\nthree\nfour\nhit: 39\nfive\nhit: 40"
const records = "name=☕\nid=17\0name=Élodie\nid=23\0end\0"
const large = "normal row\n".repeat(50_000).concat("failed 25\n", "x".repeat(200_000), "failed 88")
const nested = (depth: number, text: string, open = "(", close = ")") =>
  open.repeat(depth).concat(text, close.repeat(depth))
const bytePath = (name: string) => Uint8Array.from(name, (char) => char.charCodeAt(0))

export const cases: readonly LinuxCase[] = [
  {
    name: "extract values with PCRE2 and keep the byte offsets of the captures",
    files: { events: "id=102; id=77;\nid=314?\nnot-id=91;\n" },
    run: [
      command("-obnP", "id=\\K[0-9]+(?=;)", "events"),
      command("-oP", "(?<!-)id=(?!77)\\d+", "events"),
      command("-oP", "(?<=id=)\\d++", "events"),
      command("-P", "(?!)", "events"),
    ],
  },
  {
    name: "Unicode properties, grapheme clusters and case folding",
    files: { words: "Σίσυφος 14\nעוגה ٢\ncafe\u0301\nÉLODIE\n" },
    run: [
      utf8("-oP", "\\p{Greek}+|\\p{Hebrew}+", "words"),
      utf8("-oP", "\\p{Nd}+", "words"),
      utf8("-oP", "(?<=caf)\\X", "words"),
      utf8("-iP", "^élodie$", "words"),
      utf8("-Fi", "é", "words"),
    ],
  },
  {
    name: "repeated words and both capital and small sharp s without regard to case",
    files: {
      repeated: "groß groß\nweiß ich weiß\nßß\nStraße Straße\n",
      both: "xẞ ß\nSTRAẞE straße\n",
    },
    run: [
      utf8("-niE", "(\\w+) \\1", "repeated"),
      utf8("-niE", "(weiß) ich \\1", "repeated"),
      utf8("-niG", "\\(ß\\)\\1", "repeated"),
      utf8("-niw", ".*ß", "repeated"),
      utf8("-nio", "ß", "both"),
      utf8("-nio", "ẞ", "both"),
      utf8("-nioF", "straße", "both"),
      utf8("-nioP", "ß", "both"),
      utf8("-ni", "[^ß]", "both"),
    ],
  },
  {
    name: "basic, extended and fixed interpretations of one pattern",
    files: { lines: "a.+c\nabbc\nab+c\n", patterns: "b{2}\n.+\n" },
    run: [
      command("-n", "a.+c", "lines"),
      command("-nE", "a.+c", "lines"),
      command("-nF", "a.+c", "lines"),
      command("-Eo", "-f", "patterns", "lines"),
      command("-Fo", "-f", "patterns", "lines"),
    ],
  },
  {
    name: "numbered matches, fixed literals, quiet success and no match on stdin",
    run: [
      { ...command("-nvi", "hit"), stdin: "hit\nMISS\nHIT\n" },
      { ...command("-nE", "^(ab)+$"), stdin: "ab\nabab\na+b\n" },
      { ...command("-Fin", "a+b"), stdin: "a+b\naaab\nA+B\n" },
      { ...command("-q", "needle"), stdin: "alpha\nneedle\nomega\n" },
      { ...command("missing"), stdin: "alpha\nbeta\n" },
    ],
  },
  {
    name: "back references and multiple patterns",
    files: { pairs: "abc abc\nabc abcd\n123 123\nx+y\n", pats: "^abc\n^123" },
    run: [
      command("-Gn", "^\\([a-z]*\\) \\1$", "pairs"),
      command("-E", "^([[:alnum:]]+) \\1$", "pairs"),
      command("-Fwx", "-e", "x+y", "pairs"),
      command("-v", "-f", "pats", "pairs"),
      { ...command("-nE", "-e", "^[[:digit:]]+$", "-e", "xx"), stdin: "15\nskip\nxx" },
    ],
  },
  {
    name: "patterns that nest or repeat groups hundreds of times",
    files: { words: "aab\nold\nbbb\n" },
    run: [
      command("-nE", nested(1000, "a"), "words"),
      command("-nG", nested(1000, "a", "\\(", "\\)"), "words"),
      command("-nE", nested(1000, "b").concat("\\1"), "words"),
      utf8("-niE", nested(1000, "B").concat("\\1"), "words"),
      utf8("-nP", nested(200, "b").concat("\\1"), "words"),
      command("-noE", "(((a?)?)?){226}", "words"),
    ],
  },
  {
    name: "records that span lines and end in NUL",
    files: { records },
    run: [
      utf8("-zoP", "(?s)name=\\K.*?(?=\\nid)", "records"),
      command("-zn", "id=", "records"),
      command("-zco", "name=", "records"),
    ],
  },
  {
    name: "binary detection, text across NUL and invalid UTF-8",
    files: { blob: new Uint8Array([97, 0, 98, 10, 255, 98, 10]) },
    run: [
      command("-c", "b", "blob"),
      command("-I", "b", "blob"),
      command("-ab", "a.b", "blob"),
      command("-aoP", "a\\x00b", "blob"),
      utf8("-anP", "b", "blob"),
    ],
  },
  {
    name: "recursion visits an explicit link and only -R follows a discovered link",
    files: {
      "src/dir/main.ts": { text: "hit\n", mode: 0o444 },
      "src/dir/skip.js": "hit\n",
      "src/vendor/skip.ts": "hit\n",
      "links/file": { link: "../src/dir/main.ts" },
      alias: { link: "src/dir" },
    },
    run: [
      command("-rn", "--include=*.ts", "--exclude-dir=vendor", "hit", "src"),
      command("-r", "--exclude=*.js", "hit", "alias"),
      command("-r", "hit", "links"),
      command("-R", "hit", "links"),
      command("-d", "skip", "hit", "src"),
    ],
  },
  {
    name: "wildcards and file names with a byte outside UTF-8",
    files: [
      [bytePath("dir/x\xff.txt"), "found\n"],
      ["dir/other.bin", "skip\n"],
    ],
    run: [
      utf8("-rh", "--include=*.txt", "found", "dir"),
      utf8("-rh", "--exclude=*.txt", "found", "dir"),
      command("-rh", "--include=x?.txt", "found", "dir"),
      command("-rlZ", "--include=*.txt", "found", "dir"),
    ],
  },
  {
    name: "counts and lists with dash, whitespace and newline in file names",
    files: { "-q": lines, "two words\n.txt": "miss\n", empty: "" },
    run: [
      command("-lZ", "hit", "--", "-q", "two words\n.txt", "empty"),
      command("-L", "hit", "--", "-q", "two words\n.txt", "empty"),
      command("-L", "hit", "empty"),
      command("-Hcm2", "hit", "--", "-q", "empty"),
      command("-hc", "hit", "--", "-q", "empty"),
    ],
  },
  {
    name: "contexts, group separators, colours and a final partial line",
    files: { log: lines },
    run: [
      command("-C1", "-n", "hit", "log"),
      command("-B1", "-A2", "--group-separator=...", "-m2", "hit", "log"),
      command("--color=always", "-n", "hit", "log"),
      { ...command("-H", "--label=in", "--line-buffered", "hit"), stdin: lines },
    ],
  },
  {
    name: "quiet success after a failed open and silent errors",
    files: { log: lines, "dir/file": "hi" },
    run: [
      command("-s", "hit", "missing"),
      command("-qs", "hit", "missing", "log"),
      command("-s", "hit", "dir"),
    ],
  },
  {
    name: "long lines and matches across buffers",
    files: { large },
    run: [
      command("-cF", "normal", "large"),
      command("-nboP", "failed \\K\\d+", "large"),
      command("-E", "x{20}failed", "large"),
    ],
  },
]
