import type { Fixture, LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"

type Files = Readonly<Record<string, Fixture>>

const UTF8 = { LC_ALL: "C.UTF-8" } as const
const COLORS = { TERM: "xterm" } as const
const LS_COLORS = "rs=0:di=01;34:ln=01;36:or=40;31;01:mi=05;37;41:ex=01;32:*.gz=01;31:*.c=33:fi=00"

const tree = (...args: readonly string[]): LinuxCommand => ({ argv: ["tree", ...args] })
const treeIn = (env: Readonly<Record<string, string>>, ...args: readonly string[]) => ({
  ...tree(...args),
  env,
})
/** Reads its paths from standard input. */
const treeOf = (
  stdin: string | Uint8Array,
  args: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
): LinuxCommand => ({ ...treeIn(env, "--fromfile", ...args, "."), stdin })

const project: Files = {
  "README.md": "# Project\n",
  Makefile: "all:\n",
  ".hidden": "",
  ".config/settings.json": "{}",
  "src/main.c": "int main(void) { return 0; }\n",
  "src/util.c": "",
  "src/util.h": "",
  "src/deep/er/still/leaf.txt": "leaf\n",
  "docs/guide.md": "",
  "docs/images/logo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0xff]),
  "bin/run.sh": { text: "#!/bin/sh\n", mode: 0o755 },
  "build.tar.gz": "",
}

const links: Files = {
  "here/file": "text",
  "here/loop": { link: "." },
  "here/up": { link: ".." },
  "here/other": { link: "../there" },
  "there/back": { link: "../here" },
  "there/data": "data",
  "to-file": { link: "here/file" },
  "to-folder": { link: "there" },
  absolute: { link: "/tmp/linux-cases/there" },
  broken: { link: "nowhere" },
  self: { link: "self" },
}

const oddNames: Files = {
  " leading": "",
  "-dash": "",
  "a b c": "",
  "back\\slash": "",
  "bell\u0007": "",
  "escape\u001b[31m": "",
  "new\nline": "",
  'quote"double': "",
  "quote'single": "",
  "tab\there": "",
  "<&>": "",
  "percent%20#?": "",
  "café/crème": "",
  "日本/語": "",
  "🧇 waffle": "",
  ["n".repeat(255)]: "",
}

const versions: Files = Object.fromEntries(
  ["v1.10", "v1.9", "v1.2", "v1.02", "v1.002", "v10", "v9", "a01", "a1", "B", "b", "_"].map(
    (name) => [name, ""],
  ),
)

const sized = (bytes: number) => new Uint8Array(bytes)
/** The size of a folder is the filesystem's own, so these cases start at a link, whose size is its text's. */
const sizes: Files = {
  "sizes/empty": "",
  "sizes/one": "1",
  "sizes/999": sized(999),
  "sizes/1000": sized(1000),
  "sizes/1023": sized(1023),
  "sizes/1024": sized(1024),
  "sizes/10189": sized(10_189),
  "sizes/1000000": sized(1_000_000),
  "sizes/1048576": sized(1_048_576),
  start: { link: "sizes" },
}

const rights: Files = {
  "rights/none": { text: "", mode: 0 },
  "rights/plain": "",
  "rights/program": { text: "", mode: 0o755 },
  "rights/group": { text: "", mode: 0o070 },
  "rights/others": { text: "", mode: 0o007 },
  "rights/write": { text: "", mode: 0o222 },
  "rights/everything": { text: "", mode: 0o777 },
}

const ignored: Files = {
  ".git/info/exclude": "*.local\n",
  ".gitignore": "# comment\n*.o\n/build\n!keep.o\ntrailing \\ \n**/cache\nlogs/\n",
  "keep.o": "",
  "drop.o": "",
  "note.local": "",
  "build/out": "",
  "src/build/kept": "",
  "src/part.o": "",
  "src/cache/x": "",
  "src/.gitignore": "*.tmp\n",
  "src/one.tmp": "",
  "src/two.txt": "",
  "logs/today": "",
  "other.tmp": "",
}

const described: Files = {
  ".info":
    "# comment\nREADME.md\n\tRead this first.\nsrc\nlib\n\tTwo names,\n\ttwo lines.\n*.c\n\tOne\n\tTwo\n\tThree\n\tFour\n",
  "README.md": "",
  "src/main.c": "",
  "src/.info": "local.h\n\tFrom the inner file.\n",
  "src/local.h": "",
  "lib/x": "",
  "elsewhere.info": "x\n\tNamed by an option.\n",
}

const paths = [
  "a/b/c.txt",
  "a/b/d.txt",
  "a/empty/",
  "./a/e",
  "/rooted/file",
  "z -> a/b",
  "twice",
  "twice",
  "",
  "windows\r",
  "last",
].join("\n")

const tabbed = "top\n\tinner\n\t\tleaf\n\tlink -> target\nsecond\n\t\t\torphan\n\tchild\n"

const manyPaths = Array.from(
  { length: 20_000 },
  (_, index) => `part-${index % 200}/item-${index}.txt\n`,
).join("")
const deepPath = `${"d/".repeat(500)}leaf\n`
const notUtf8 = Uint8Array.from([
  0x66, 0xff, 0xfe, 0x2f, 0xc3, 0x28, 0x0a, 0x63, 0x61, 0x66, 0xc3, 0xa9, 0x0a, 0x80, 0x0a,
])
const manyFiles: Files = Object.fromEntries(
  Array.from({ length: 300 }, (_, index) => [`many/file-${index}`, ""] as const),
)

export const cases: readonly LinuxCase[] = [
  {
    name: "a project, its hidden files, folders alone and levels",
    files: project,
    run: [
      tree(),
      tree("-a"),
      tree("-d"),
      tree("-L", "1"),
      tree("-L2"),
      tree("-dL", "2", "src"),
      tree("-f"),
      tree("-if", "src"),
      tree("-F"),
      tree("--noreport"),
      tree("-x"),
      tree("src", "docs/", "README.md"),
      tree("/tmp/linux-cases/src"),
      tree("src/.."),
      tree("--", "bin"),
      tree("--condense"),
      tree("--compress", "2"),
      tree("--compress=-3"),
      tree("--compress", "9"),
    ],
  },
  {
    name: "patterns",
    files: project,
    run: [
      tree("-P", "*.c"),
      tree("-P", "*.c|*.h", "--prune"),
      tree("-P", "*.C", "--ignore-case", "--prune"),
      tree("-P", "docs", "--matchdirs", "--prune"),
      tree("-P", "[a-m]*", "-I", "src"),
      tree("-I", "*.md", "-I", "bin|deep"),
      tree("-I", "[^s]*"),
      tree("-I", "src/util*"),
      tree("-P", "ma?n.c", "src"),
      tree("-P", "nothing", "--prune"),
      tree("-P", "[unclosed"),
    ],
  },
  {
    name: "order",
    files: { ...versions, "folder/x": "", Zone: "" },
    run: [
      tree(),
      tree("-r"),
      tree("-v"),
      tree("-vr"),
      tree("-t"),
      tree("--dirsfirst"),
      tree("--filesfirst"),
      tree("--sort", "version", "--dirsfirst"),
      tree("--sort=mtime"),
      treeIn(UTF8),
    ],
  },
  {
    name: "sizes",
    files: sizes,
    run: [
      tree("-s", "start"),
      tree("-h", "start"),
      tree("--si", "start"),
      tree("--du", "start"),
      tree("--du", "-h", "start"),
      tree("--sort=size", "-s", "start"),
      tree("--sort=size", "-r", "start"),
      tree("-sJ", "start"),
      tree("-sX", "start"),
      tree("-hJ", "start"),
      tree("--filelimit", "8", "start"),
      tree("--filelimit=9", "start"),
      tree("--filelimit", "8", "."),
    ],
  },
  {
    name: "rights and times",
    files: rights,
    run: [
      tree("-p"),
      tree("-pJ"),
      tree("-pX"),
      tree("-F", "rights"),
      tree("-p", "--metafirst"),
      tree("-D", "rights/plain"),
      tree("-D", "--timefmt", "%Y-%m-%d %H:%M:%S %Z", "rights/plain"),
    ],
  },
  {
    name: "links and loops",
    files: links,
    run: [
      tree(),
      tree("-l"),
      tree("-lf"),
      tree("-lL", "2"),
      tree("-d"),
      tree("-dl"),
      tree("-F"),
      tree("-J"),
      tree("-lJ"),
      tree("-lX"),
      tree("to-folder", "broken"),
      tree("to-folder/"),
    ],
  },
  {
    name: "pruning follows a link out of the tree and stops at the link back",
    files: {
      "start/out": { link: "../other" },
      "other/back": { link: "../start" },
      "other/data": "data",
    },
    run: [tree("--prune", "-l", "start")],
  },
  {
    name: "odd names",
    files: oddNames,
    run: [
      tree(),
      tree("-q"),
      tree("-N"),
      tree("-Q"),
      treeIn(UTF8),
      treeIn(UTF8, "-q"),
      treeIn(UTF8, "-N"),
      treeIn(UTF8, "-Q"),
      treeIn(UTF8, "-J"),
      treeIn(UTF8, "-X"),
      treeIn(UTF8, "-H", "https://example.com/files"),
      tree("-J"),
      tree("-H", "."),
      tree("--", "-dash"),
    ],
  },
  {
    name: "line drawing",
    files: { "a/b": "", "a/c/d": "", e: "" },
    run: [
      tree(),
      treeIn(UTF8),
      tree("-A"),
      tree("-S"),
      treeIn(UTF8, "--charset", "ascii"),
      tree("--charset=UTF-8"),
      tree("--charset=Shift_JIS"),
      tree("--charset=KOI8-R"),
      treeIn({ TREE_CHARSET: "utf8" }),
      treeIn({ TREE_CHARSET: "IBM850" }, "-i"),
      treeIn({ LC_ALL: "", LC_CTYPE: "C.UTF-8" }),
      treeIn({ LC_ALL: "", LANG: "C.UTF-8" }),
    ],
  },
  {
    name: "colors in a pipe",
    files: { ...project, ...links },
    run: [
      treeIn({ ...COLORS, LS_COLORS }),
      treeIn({ ...COLORS, LS_COLORS }, "-C"),
      treeIn({ ...COLORS, LS_COLORS }, "-C", "-n"),
      treeIn({ ...COLORS, LS_COLORS: "di=35:ln=target" }, "-C"),
      treeIn({ ...COLORS, LS_COLORS, TREE_COLORS: "di=36" }, "-C"),
      treeIn(COLORS, "-C"),
      treeIn({ ...COLORS, CLICOLOR_FORCE: "1" }),
      treeIn({ ...COLORS, CLICOLOR_FORCE: "1", NO_COLOR: "1" }),
      treeIn({ LS_COLORS }, "-C"),
      treeIn({ ...COLORS, LS_COLORS }, "-C", "--version"),
    ],
  },
  {
    name: "ignored by Git",
    files: ignored,
    run: [
      tree("-a", "--gitignore"),
      tree("--gitignore", "src"),
      tree("-a"),
      tree("--gitfile", "src/.gitignore"),
      tree("--gitfile=absent"),
      tree("--gitignore", "--prune"),
      tree("--gitignore", "-J"),
      treeIn({ GIT_DIR: "/tmp/linux-cases/.git" }, "--gitignore", "src"),
    ],
  },
  {
    name: "described by .info",
    files: described,
    run: [
      tree("--info"),
      treeIn(UTF8, "--info"),
      tree("--info", "src"),
      tree("--infofile", "elsewhere.info"),
      tree("--infofile=absent"),
      tree("--info", "-J"),
      tree("--info", "-X"),
      tree("--info", "-H", "."),
    ],
  },
  {
    name: "JSON, XML and HTML",
    files: { ...project, "intro.html": "<main>\n", "outro.html": "</main>\n" },
    run: [
      tree("-J"),
      tree("-Ji", "--noreport"),
      tree("-JL", "1"),
      tree("-X"),
      tree("-Xd"),
      treeIn(UTF8, "-X"),
      tree("-H", "https://example.com/files"),
      tree("-H", "-base", "-T", "My files", "-C", "src"),
      tree("-H", ".", "--nolinks", "--charset", "utf-8"),
      tree("-H", ".", "--hintro", "intro.html", "--houtro=outro.html"),
      tree("-H", ".", "--hintro", "absent.html", "bin"),
      tree("--hyperlink", "--authority", "example.com"),
      tree("--hyperlink", "--authority=.", "--scheme", "https", "src"),
    ],
  },
  {
    name: "output files",
    files: project,
    run: [
      tree("-o", "tree.txt", "src"),
      tree("-J", "-o", "tree.json", "src"),
      tree("-H", ".", "-L", "1", "-R", "-o", "00Tree.html"),
      tree("-o", "absent/tree.txt"),
      tree("-o", "src"),
    ],
  },
  {
    name: "paths from a file",
    files: { "paths.txt": paths, "tabs.txt": tabbed, "empty.txt": "" },
    run: [
      tree("--fromfile", "paths.txt"),
      treeOf(paths),
      treeOf(paths, ["--fflinks"]),
      treeOf(paths, ["-J", "--fflinks"]),
      treeOf(paths, ["-P", "*.txt", "--prune"]),
      treeOf(paths, ["-L", "1", "-d"]),
      tree("-psD", "--fromfile", "paths.txt"),
      tree("--fromtabfile", "tabs.txt"),
      tree("--fromtabfile", "--fflinks", "tabs.txt"),
      { ...tree("--fromtabfile", "."), stdin: tabbed },
      tree("--fromfile", "empty.txt"),
      tree("--fromfile", "absent.txt"),
      treeOf(""),
      treeOf(notUtf8),
      treeOf(notUtf8, [], UTF8),
      treeOf(notUtf8, ["-N"], UTF8),
      treeOf(notUtf8, ["-q"], UTF8),
    ],
  },
  {
    name: "large and deep",
    files: manyFiles,
    run: [
      tree(),
      tree("-v"),
      tree("-J"),
      treeOf(manyPaths),
      treeOf(manyPaths, ["-vJ"]),
      treeOf(deepPath),
      treeOf(deepPath, ["--condense"]),
    ],
  },
  {
    name: "errors, help and versions",
    files: { file: "", "folder/x": "" },
    run: [
      tree("absent"),
      tree("absent", "folder"),
      tree("absent", "-J"),
      tree("absent", "-X"),
      tree("file"),
      tree("file/x"),
      tree("-L", "0"),
      tree("-L", "word"),
      tree("-L"),
      tree("-P"),
      tree("-I"),
      tree("-H"),
      tree("-T"),
      tree("-o"),
      tree("-y"),
      tree("--nonsense"),
      tree("--acl"),
      tree("--charset"),
      tree("--charset="),
      tree("--filelimit"),
      tree("--sort=nonsense"),
      tree("--opt-toggle", "-aa"),
      tree("--version"),
      treeIn(UTF8, "--version"),
      tree("--help"),
      treeIn({ ...COLORS, LS_COLORS }, "-C", "--help"),
    ],
  },
]
