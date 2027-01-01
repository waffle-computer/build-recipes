import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"
import { FAMILY } from "../../../tools/release-schema.ts"

const sed = FAMILY.SED
const utf8 = { LC_ALL: "C.UTF-8" }
const pair = { a: "one\ntwo\n", b: "three\nfour" }
const link = { "d/file": "old\n", alias: { link: "d/file" }, next: { link: "alias" } }
const select = (script: string, stdin: string): LinuxCommand => ({
  argv: [sed, "-n", script],
  stdin,
})
const extended = (pattern: string, stdin: string, env?: LinuxCommand["env"]): LinuxCommand => ({
  argv: [sed, "-E", `s/${pattern}/<&>/`],
  stdin,
  env,
})

export const cases: readonly LinuxCase[] = [
  {
    name: "edit a file in place without adding a final newline",
    files: { input: "alpha\nbeta" },
    run: [{ argv: [sed, "-i", "s/alpha/NO/", "input"] }],
  },
  {
    name: "edit several files with separate line numbers and backups",
    files: pair,
    run: [{ argv: [sed, "-i.bak", "1s/^/first: /;$s/$/!/", "a", "b"] }],
  },
  {
    name: "replace an existing backup and copy its permissions",
    files: { "old copy": "stale", copy: { text: "old\n", mode: 0o6751 } },
    run: [{ argv: [sed, "-iold *", "s/old/new/", "copy"] }],
  },
  {
    name: "edit a read-only file in a writable directory",
    files: { "café/- my file": { text: "one\n", mode: 0o444 } },
    run: [{ argv: [sed, "-i", "s/one/two/", "café/- my file"] }],
  },
  {
    name: "replace a link, leaving its target alone",
    files: link,
    run: [{ argv: [sed, "-i", "s/old/new/", "alias"] }],
  },
  {
    name: "follow a chain of relative links and back up the target",
    files: link,
    run: [{ argv: [sed, "--follow-symlinks", "-i.bak", "s/old/new/", "next"] }],
  },
  {
    name: "continue past a missing input and report failure",
    files: pair,
    run: [{ argv: [sed, "-i", "s/^/#/", "a", "missing", "b"] }],
  },
  {
    name: "keep the original when it cannot move to the backup's place",
    files: { note: "old\n", "note.bak/inside": "kept\n" },
    run: ["-i.bak", "-iabsent/*"].map((option) => ({ argv: [sed, option, "s/old/new/", "note"] })),
  },
  {
    name: "refuse to follow a broken link",
    files: { broken: { link: "absent" } },
    run: [{ argv: [sed, "--follow-symlinks", "-i", "s/old/new/", "broken"] }],
  },
  {
    name: "quit in the first of two files",
    files: pair,
    run: [{ argv: [sed, "-i", "1q", "a", "b"] }],
  },
  {
    name: "a failed w command leaves only the original file",
    files: { input: "a".repeat(16384) + "\n" },
    run: [{ argv: [sed, "-i.bak", "-e", "s/a/b/g", "-e", "w /dev/full", "input"] }],
  },
  {
    name: "refuse in-place editing on a directory",
    files: { "dir/inside": "text" },
    run: [{ argv: [sed, "-i", "d", "dir"] }],
  },
  {
    name: "reset ranges, line numbers and hold space between files",
    files: pair,
    run: [
      { argv: [sed, "-sn", "1h;$G;=;p", "a", "b"] },
      { argv: [sed, "-n", "1h;$G;=;p", "a", "b"] },
    ],
  },
  {
    name: "read, write and run a script with relative paths",
    files: { "input.txt": "alpha\nbeta\n", "extra.txt": "extra\n", "script.sed": "s/alpha/ONE/\n" },
    run: ["", "/forged/missing-dir"].flatMap((PWD): LinuxCommand[] => {
      const env = PWD ? { PWD } : undefined
      return [
        { argv: [sed, "-f", "script.sed", "input.txt"], env },
        { argv: [sed, "-e", "1r extra.txt", "-e", "s/alpha/WRITTEN/w out", "input.txt"], env },
        { argv: [sed, "-n", "s/alpha/WRITTEN/w silent", "input.txt"], env },
      ]
    }),
  },
  {
    name: "NUL records with embedded newlines",
    run: [{ argv: [sed, "-z", "s/^/[/;s/$/]/"], stdin: "a\nb\0\0c\0last" }],
  },
  {
    name: "pass through invalid UTF-8 and embedded NUL",
    run: [{ argv: [sed, "s/a/X/g"], stdin: Uint8Array.of(255, 0, 97, 128, 10, 192) }],
  },
  {
    name: "UTF-8 transliteration and case conversion",
    run: [
      { argv: [sed, "y/猫éβ/犬àδ/"], env: utf8, stdin: "猫 café β\n" },
      { argv: [sed, "s/école/\\U&/;s/ÅNGSTRÖM/\\L&/"], env: utf8, stdin: "école ÅNGSTRÖM\n" },
    ],
  },
  {
    name: "extended patterns, captures and substitutions",
    run: [
      { argv: [sed, "-En", "s/^([a-z]+)=([0-9]+)$/\\2:\\1/p"], stdin: "x=123\nignore\nabc=4\n" },
    ],
  },
  {
    name: "patterns that nest or repeat groups hundreds of times",
    run: [
      extended("(((a?)?)?){226}", "aab\n"),
      extended("(([^,]*),?){339}", "one,two,three\n"),
      extended("([a-z]* ?){509}", "one two three\n"),
      extended("(a?){678}", "aab\n"),
      extended("^(.{0,2031})", "a line\n"),
      extended(`${"(".repeat(509)}a${")".repeat(509)}`, "aab\n", utf8),
    ],
  },
  {
    name: "branch after substitutions and print a range",
    run: [
      select(":again;s/  / /g;t again;/start/,/end/p", "skip\nstart\nx    y\nend\nskip\n"),
      select("N;P;D", "one\ntwo\nthree\n"),
      select("2~3p", "a\nb\nc\nd\ne\nf\n"),
    ],
  },
  {
    name: "grow the pattern space for a long line and preserve its tail",
    files: { input: "word ".repeat(60000) + "end" },
    run: [{ argv: [sed, "-i", "s/end$/done/", "input"] }],
  },
  {
    name: "quit with a requested status",
    run: [{ argv: [sed, "2q17"], stdin: "one\ntwo\nthree\n" }],
  },
  {
    name: "syntax errors and a missing script",
    run: [{ argv: [sed, "s/abc/"] }, { argv: [sed, "/[/p"] }, { argv: [sed, "-f", "absent"] }],
  },
  {
    name: "sandbox rejects command execution and file writes",
    run: [
      { argv: [sed, "--sandbox", "e echo unsafe"], stdin: "text\n" },
      { argv: [sed, "--sandbox", "w result"], stdin: "text\n" },
    ],
  },
]
