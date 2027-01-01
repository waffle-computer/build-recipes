import type { GitScenario, ScenarioStep } from "./scenarios.ts"

type Command = Pick<
  Extract<ScenarioStep, { kind: "git" }>,
  "kind" | "args" | "expectExit" | "expectStdout" | "checkFiles"
>
type Step = Command | Extract<ScenarioStep, { kind: "write" | "remove" }>
type EncodingScenario = Omit<GitScenario, "steps"> & { readonly steps: readonly Step[] }

const SHIFT_JIS = Uint8Array.of(0x93, 0xfa, 0x96, 0x7b, 0x0a) // 日本
const LATIN1 = Uint8Array.of(0x63, 0x61, 0x66, 0xe9, 0x0a) // café
const UTF16 = Uint8Array.of(0xff, 0xfe, 0x63, 0, 0x61, 0, 0x66, 0, 0xe9, 0, 0x0a, 0)

function git(...args: string[]): Command {
  return { kind: "git", args, expectExit: 0 }
}

function write(path: string, text: string | Uint8Array): Step {
  return { kind: "write", path, text }
}

const init = git("init", "-q", "-b", "main")
const patchBase: readonly Step[] = [
  init,
  git("commit", "-q", "--allow-empty", "-m", "base"),
  write("file", "change\n"),
  git("add", "file"),
]

function encodedCommit(encoding: string, message: Uint8Array): Step[] {
  return patchBase.concat(
    write("message", message),
    git("-c", `i18n.commitEncoding=${encoding}`, "commit", "-q", "-F", "message"),
    git("cat-file", "commit", "HEAD"),
  )
}

const japanese = encodedCommit("SHIFT-JIS", SHIFT_JIS)
const french = encodedCommit("ISO-8859-1", LATIN1)

// A successful rewrite must drop the old encoding header and store the message as UTF-8.
function rewritten(subject: string): Step[] {
  return [
    git("cat-file", "commit", "HEAD"),
    { ...git("log", "-1", "--format=%e:%s"), expectStdout: `:${subject}\n` },
  ]
}

function rewrite(name: string, ...commands: Command[]): EncodingScenario {
  return {
    name: `iconv: ${name} preserves a Shift-JIS subject`,
    area: "encoding",
    steps: japanese.concat(commands, rewritten("日本")),
  }
}

function mail(
  direction: string,
  start: readonly Step[],
  subject: string,
  output: readonly string[] = [],
): EncodingScenario {
  const format = output.concat("format-patch", "-1")
  return {
    name: `iconv: format-patch ${direction} and am`,
    area: "encoding",
    steps: start.concat(
      git(...format, "--stdout"),
      git(...format, "--numbered-files", "-o", "mail"),
      git("reset", "-q", "--hard", "HEAD^"),
      git("am", "-q", "mail/1"),
      rewritten(subject),
    ),
  }
}

const utf8 = patchBase.concat(git("commit", "-q", "-m", "café"))
const outputLatin1 = ["-c", "i18n.logOutputEncoding=ISO-8859-1"]
const checkout = { "little.txt": UTF16, "japanese.txt": SHIFT_JIS }

export const encodingScenarios: readonly EncodingScenario[] = [
  rewrite("rebase", git("rebase", "-q", "--force-rebase", "HEAD^")),
  rewrite("cherry-pick", git("reset", "-q", "--hard", "HEAD^"), git("cherry-pick", "ORIG_HEAD")),
  rewrite("commit --amend", git("commit", "--amend", "--no-edit", "-q")),
  mail("from Shift-JIS to UTF-8", japanese, "日本"),
  mail("from ISO-8859-1 to UTF-8", french, "café"),
  mail("from UTF-8 to ISO-8859-1", utf8, "café", outputLatin1),
  {
    name: "iconv: log converts the commit subject to the requested output encoding",
    area: "encoding",
    steps: french.concat(
      { ...git("log", "-1", "--format=%s"), expectStdout: "café\n" },
      { ...git("log", "-1", "--format=%s", "--encoding=ISO-8859-1"), expectStdout: LATIN1 },
      { ...git("log", "-1", "--format=%s", "--encoding=unknown"), expectStdout: "café\n" },
    ),
  },
  {
    name: "iconv: i18n.logOutputEncoding emits ISO-8859-1 bytes",
    area: "encoding",
    steps: utf8.concat({
      ...git(...outputLatin1, "log", "-1", "--format=%s"),
      expectStdout: LATIN1,
    }),
  },
  {
    name: "iconv: working-tree-encoding restores Shift-JIS and UTF-16 and rejects invalid input",
    area: "encoding",
    steps: [
      init,
      write(
        ".gitattributes",
        [
          "little.txt working-tree-encoding=UTF-16LE-BOM",
          "wide.txt working-tree-encoding=UTF-16",
          "japanese.txt working-tree-encoding=SHIFT-JIS",
          "bad.txt working-tree-encoding=SHIFT-JIS",
          "unknown.txt working-tree-encoding=unknown",
          "",
        ].join("\n"),
      ),
      write("little.txt", UTF16),
      write("wide.txt", UTF16),
      write("japanese.txt", SHIFT_JIS),
      git("add", "."),
      { ...git("show", ":wide.txt"), expectStdout: "café\n" },
      { ...git("show", ":little.txt"), expectStdout: "café\n" },
      { ...git("show", ":japanese.txt"), expectStdout: "日本\n" },
      git("commit", "-q", "-m", "encoded files"),
      { kind: "remove", path: "little.txt" },
      { kind: "remove", path: "wide.txt" },
      { kind: "remove", path: "japanese.txt" },
      { ...git("checkout", "--", "."), checkFiles: checkout },
      // Generic UTF-16 can use either byte order. Re-adding checks the BOM and the decoded text.
      git("add", "--renormalize", "."),
      git("diff", "--cached", "--exit-code"),
      write("bad.txt", Uint8Array.of(0x81)),
      write("unknown.txt", "text\n"),
      { ...git("add", "bad.txt"), expectExit: 128 },
      { ...git("add", "unknown.txt"), expectExit: 128 },
    ],
  },
  {
    name: "iconv: log falls back to UTF-8 for an unrepresentable character",
    area: "encoding",
    steps: utf8.concat({
      ...git("-c", "i18n.logOutputEncoding=ASCII", "log", "-1", "--format=%s"),
      expectStdout: "café\n",
    }),
  },
  {
    name: "iconv: checkout keeps UTF-8 when a character is unrepresentable in ASCII",
    area: "encoding",
    steps: [
      init,
      write("french", "café\n"),
      git("add", "french"),
      write(".gitattributes", "french working-tree-encoding=ASCII\n"),
      { kind: "remove", path: "french" },
      { ...git("checkout", "--", "french"), checkFiles: { french: "café\n" } },
    ],
  },
]
