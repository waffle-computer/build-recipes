import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"

const change = "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n"
const context = "--- file\n+++ file\n@@ -1,3 +1,3 @@\n first\n-old\n+new\n last\n"
const original = { file: "old\n" }
const noNewline = "\\ No newline at end of file\n"
const apply = (stdin: string | Uint8Array, ...args: string[]): LinuxCommand => ({
  argv: ["patch", "-f", ...args],
  stdin,
})
const lines = 80_000
const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0))

export const cases: readonly LinuxCase[] = [
  { name: "upstream version", run: [{ argv: ["patch", "--version"] }] },
  {
    name: "strip two directories and keep executable permissions on both copies",
    files: { "bin/file": { text: "old\n", mode: 0o751 } },
    run: [apply(change.replaceAll("/file", "/src/bin/file"), "-p2", "-b")],
  },
  { name: "reverse", files: { file: "new\n" }, run: [apply(change, "-p1", "-R")] },
  {
    name: "check without writing files or backups",
    files: original,
    run: [apply(change, "-p1", "--dry-run", "-b")],
  },
  {
    name: "separate input and output names",
    files: { ...original, "fix.diff": change },
    run: [{ argv: ["patch", "-p1", "-i", "fix.diff", "-o", "new file"] }],
  },
  {
    name: "write the result to stdout",
    files: original,
    run: [apply(change, "-p1", "-o", "-")],
  },
  {
    name: "merge two independent insertions",
    files: { file: "first\nold\nlocal\nlast\n" },
    run: [
      apply("--- file\n+++ file\n@@ -1,3 +1,4 @@\n first\n+incoming\n old\n last\n", "--merge"),
    ],
  },
  {
    name: "merge conflict with a local addition",
    files: { file: "first\nold\nextra\nlast\n" },
    run: [apply(context, "--merge")],
  },
  {
    name: "merge conflict shows all three versions",
    files: { file: "first\nlocal\nlast\n" },
    run: [apply(context, "--merge=diff3")],
  },
  {
    name: "fuzz discards changed outer context",
    files: { file: "different\nold\nlast\n" },
    run: [apply(context, "-F1")],
  },
  {
    name: "an exact match at an offset",
    files: { file: "intro\nfirst\nold\nlast\n" },
    run: [apply(context, "-F0")],
  },
  {
    name: "keep the good hunk and reject the other",
    files: { file: "old\ninterlude\nlocal\n" },
    run: [apply(change + "@@ -3 +3 @@\n-upstream\n+replacement\n", "-p1")],
  },
  {
    name: "create a directory and remove an obsolete file",
    files: original,
    run: [
      apply(
        "--- /dev/null\n+++ src/main\n@@ -0,0 +1 @@\n+start\n--- file\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n",
        "-p0",
      ),
    ],
  },
  {
    name: "git executable bit without a content change",
    files: original,
    run: [apply("diff --git a/file b/file\nold mode 100644\nnew mode 100755\n", "-p1")],
  },
  {
    name: "git rename and edit",
    files: original,
    run: [
      apply(
        "diff --git a/file b/next\nsimilarity index 70%\nrename from file\nrename to next\n" +
          change.replace("b/file", "b/next"),
        "-p1",
      ),
    ],
  },
  {
    name: "git creates a relative symlink",
    files: original,
    run: [
      apply(
        "diff --git a/ref b/ref\nnew file mode 120000\nindex 0000000..1a010b1\n--- /dev/null\n+++ b/ref\n@@ -0,0 +1 @@\n+file\n" +
          noNewline,
        "-p1",
      ),
    ],
  },
  {
    name: "a plain diff may not replace a symlink",
    files: { file: { link: "target" }, target: "old\n" },
    run: [apply(change, "-p1")],
  },
  {
    name: "refuse a path outside the working directory",
    files: { "work/keep": "here\n", file: "old\n" },
    run: [apply(change.replaceAll("/file", "/../file"), "-d", "work", "-p1")],
  },
  {
    name: "quoted names with a tab and a space",
    files: { "two words\there": "old\n" },
    run: [apply('--- "two words\\there"\n+++ "two words\\there"\n@@ -1 +1 @@\n-old\n+new\n')],
  },
  { name: "strip CRLF", files: original, run: [apply(change.replaceAll("\n", "\r\n"), "-p1")] },
  {
    name: "binary mode retains CRLF",
    files: { file: "old\r\n" },
    run: [apply(change.replace("-old\n+new\n", "-old\r\n+new\r\n"), "-p1", "--binary")],
  },
  {
    name: "NUL and non-UTF-8 bytes",
    files: { file: bytes("o\0\xff\n") },
    run: [apply(bytes(change.replace("old", "o\0\xff").replace("new", "n\0\xfe")), "-p1")],
  },
  {
    name: "last lines without a newline",
    files: { file: "old" },
    run: [apply(change.replace("+new", noNewline + "+new") + noNewline, "-p1")],
  },
  {
    name: "use the UTC timestamp in the new header",
    files: original,
    run: [
      apply(
        change
          .replace("a/file", "a/file\t2026-01-02 03:04:05 +0000")
          .replace("b/file", "b/file\t2026-01-03 04:05:06 +0000"),
        "-p1",
        "-Z",
      ),
    ],
  },
  {
    name: "replace the last of many lines",
    files: { file: "unchanged line\n".repeat(lines) + "old\n" },
    run: [apply(change.replace("-1 +1", `-${lines + 1} +${lines + 1}`), "-p1")],
  },
  { name: "garbage input", files: original, run: [apply("not a diff\n")] },
  { name: "missing input file", run: [{ argv: ["patch", "-i", "missing.diff"] }] },
]
