import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import {
  closed,
  RedirectKind,
  type LaunchRequest,
  type Redirect,
} from "../../../tools/acceptance/launch.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import {
  openInput,
  runFamilyAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { memoryForProgram } from "../../../tools/program-wasi-command.ts"
import { grepLinuxCases } from "../../../tools/browser/grep-acceptance.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }

const grep = loadStagedProgramPackage({
  name: "grep",
  distDir: new URL("../dist", import.meta.url).pathname,
  programs: artifacts.programs,
})

const decoder = new TextDecoder()
const encoder = new TextEncoder()

interface GrepCase {
  readonly name: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly stdin?: string | Uint8Array
  readonly cwd?: string
  readonly files?: Readonly<Record<string, string | Uint8Array>>
  readonly symlinks?: Readonly<Record<string, string>>
  readonly closeStdout?: boolean
  readonly executable?: string
  readonly expectedExit: number
  readonly expectedStdout?: string
  readonly expectedStdoutLinesSorted?: readonly string[]
  readonly stderrPresent?: boolean
  readonly stderrIncludes?: string
}

async function bounded<T>(label: string, pending: Promise<T>, milliseconds = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: deadline exceeded`)), milliseconds)
  })
  try {
    return await Promise.race([pending, deadline])
  } finally {
    clearTimeout(timer)
  }
}

async function writeFixtureFiles(
  session: FamilyAcceptanceSession,
  cwd: string,
  files: Readonly<Record<string, string | Uint8Array>>,
): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = `${cwd}/${relativePath}`
    const lastSlash = fullPath.lastIndexOf("/")
    if (lastSlash > 0) await session.filesystem.mkdirp(fullPath.slice(0, lastSlash))
    await session.filesystem.writeFile(fullPath, content)
  }
}

async function writeFixtureSymlinks(
  session: FamilyAcceptanceSession,
  cwd: string,
  symlinks: Readonly<Record<string, string>>,
): Promise<void> {
  const root = await session.filesystem.root("/")
  for (const [relativePath, target] of Object.entries(symlinks))
    await root.symlink(target, `${cwd}/${relativePath}`)
}

interface GrepOptions {
  readonly executable?: string
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly stdin?: LaunchRequest["stdin"]
  readonly redirects?: readonly Redirect[]
}

function grepRequest(args: readonly string[], options: GrepOptions = {}): LaunchRequest {
  return {
    executable: options.executable ?? "/usr/bin/grep",
    argv: ["grep"].concat(args),
    cwd: options.cwd ?? "/",
    env: options.env ?? { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    stdin: options.stdin,
    redirects: options.redirects,
  }
}

async function runCase(session: FamilyAcceptanceSession, fixture: GrepCase, index: number) {
  const cwd = fixture.cwd ?? `/grep-work-${index}`
  await session.filesystem.mkdirp(cwd)
  if (fixture.files) await writeFixtureFiles(session, cwd, fixture.files)
  if (fixture.symlinks) await writeFixtureSymlinks(session, cwd, fixture.symlinks)
  const launched = grepRequest(fixture.args, {
    executable: fixture.executable,
    cwd,
    env: fixture.env ?? { PATH: "/usr/bin:/bin", PWD: cwd, LC_ALL: "C" },
    stdin: fixture.stdin,
    redirects: fixture.closeStdout ? closed(1) : [],
  })
  const result = await bounded(fixture.name, session.exec(launched))
  const stdout = decoder.decode(result.stdout)
  const stderr = decoder.decode(result.stderr)
  assert.deepEqual(
    result.exit,
    { kind: "exited", code: fixture.expectedExit, status: fixture.expectedExit },
    `${fixture.name}: exit (stderr=${JSON.stringify(stderr)})`,
  )
  if (fixture.expectedStdout !== undefined) {
    assert.equal(stdout, fixture.expectedStdout, `${fixture.name}: stdout`)
  }
  if (fixture.expectedStdoutLinesSorted !== undefined) {
    const actualLines = stdout
      .split("\n")
      .filter((line) => line.length > 0)
      .toSorted()
    const expectedLines = fixture.expectedStdoutLinesSorted.toSorted()
    assert.deepEqual(actualLines, expectedLines, `${fixture.name}: sorted stdout lines`)
  }
  if (fixture.stderrPresent !== undefined) {
    assert.equal(
      stderr.length > 0,
      fixture.stderrPresent,
      `${fixture.name}: stderr=${JSON.stringify(stderr)}`,
    )
  }
  if (fixture.stderrIncludes !== undefined) {
    assert.ok(
      stderr.includes(fixture.stderrIncludes),
      `${fixture.name}: expected stderr to include ${JSON.stringify(fixture.stderrIncludes)}, got ${JSON.stringify(stderr)}`,
    )
  }
}

const coreCases: readonly GrepCase[] = [
  {
    name: "numbered inverted ignore case",
    args: ["-nvi", "hit"],
    stdin: "hit\nMISS\nHIT\n",
    expectedExit: 0,
    expectedStdout: "2:MISS\n",
    stderrPresent: false,
  },
  {
    name: "extended quantifiers",
    args: ["-nE", "^(ab)+$"],
    stdin: "ab\nabab\na+b\n",
    expectedExit: 0,
    expectedStdout: "1:ab\n2:abab\n",
    stderrPresent: false,
  },
  {
    name: "fixed literal case insensitive",
    args: ["-Fin", "a+b"],
    stdin: "a+b\naaab\nA+B",
    expectedExit: 0,
    expectedStdout: "1:a+b\n3:A+B\n",
    stderrPresent: false,
  },
  {
    name: "repeated explicit patterns",
    args: ["-n", "-e", "TODO", "-e", "FIXME"],
    stdin: "TODO: one\nskip\nFIXME: two\n",
    expectedExit: 0,
    expectedStdout: "1:TODO: one\n3:FIXME: two\n",
    stderrPresent: false,
  },
  {
    name: "attached grouped pattern and later flags",
    args: ["-nFea+b", "-i"],
    stdin: "a+b\nA+B\naaab\n",
    expectedExit: 0,
    expectedStdout: "1:a+b\n2:A+B\n",
    stderrPresent: false,
  },
  {
    name: "dash pattern",
    args: ["-n", "-e", "-needle"],
    stdin: "-needle\nother\n",
    expectedExit: 0,
    expectedStdout: "1:-needle\n",
    stderrPresent: false,
  },
  {
    name: "empty pattern alternative",
    args: ["-ne", "missing", "-e", ""],
    stdin: "one\n\ntwo",
    expectedExit: 0,
    expectedStdout: "1:one\n2:\n3:two\n",
    stderrPresent: false,
  },
  {
    name: "newline alternatives within explicit patterns",
    args: ["-nE", "-e", "^a$\n^c$", "-e", "^d$"],
    stdin: "a\nb\nc\nd\n",
    expectedExit: 0,
    expectedStdout: "1:a\n3:c\n4:d\n",
    stderrPresent: false,
  },
  {
    name: "basic grouping across explicit patterns",
    args: ["-n", "-e", "^\\(ab\\)\\+$", "-e", "^a+b$"],
    stdin: "ab\nabab\na+b\n",
    expectedExit: 0,
    expectedStdout: "1:ab\n2:abab\n3:a+b\n",
    stderrPresent: false,
  },
  {
    name: "forced single filename",
    args: ["-Hn", "hit", "first"],
    files: { first: "hit\nmiss\n" },
    expectedExit: 0,
    expectedStdout: "first:1:hit\n",
    stderrPresent: false,
  },
  {
    name: "suppressed multiple filenames",
    args: ["-hn", "hit", "first", "second"],
    files: { first: "hit\nmiss\n", second: "hit\n" },
    expectedExit: 0,
    expectedStdout: "1:hit\n1:hit\n",
    stderrPresent: false,
  },
  {
    name: "file plus explicit standard input",
    args: ["-n", "hit", "first", "-"],
    files: { first: "hit\n" },
    stdin: "hit\n",
    expectedExit: 0,
    expectedStdout: "first:1:hit\n(standard input):1:hit\n",
    stderrPresent: false,
  },
  {
    name: "forced stdin filename",
    args: ["-Hn", "hit"],
    stdin: "hit\n",
    expectedExit: 0,
    expectedStdout: "(standard input):1:hit\n",
    stderrPresent: false,
  },
  {
    name: "last filename option wins (-Hh)",
    args: ["-Hh", "hit", "first"],
    files: { first: "hit\n" },
    expectedExit: 0,
    expectedStdout: "hit\n",
    stderrPresent: false,
  },
  {
    name: "last filename option wins (-hH)",
    args: ["-hH", "hit", "first"],
    files: { first: "hit\n" },
    expectedExit: 0,
    expectedStdout: "first:hit\n",
    stderrPresent: false,
  },
  {
    name: "counts remain per operand",
    args: ["-hc", "-e", "hit", "first", "second"],
    files: { first: "hit\nmiss\nhit", second: "miss\n" },
    expectedExit: 0,
    expectedStdout: "2\n0\n",
    stderrPresent: false,
  },
  {
    name: "option terminator and dash filename",
    args: ["-n", "-e", "hit", "--", "-input"],
    files: { "-input": "hit\n" },
    expectedExit: 0,
    expectedStdout: "1:hit\n",
    stderrPresent: false,
  },
  {
    name: "pattern option after operand",
    args: ["first", "-ne", "hit"],
    files: { first: "hit\nmiss\n" },
    expectedExit: 0,
    expectedStdout: "1:hit\n",
    stderrPresent: false,
  },
  {
    name: "no match status",
    args: ["-e", "absent", "-e", "missing"],
    stdin: "hit\n",
    expectedExit: 1,
    expectedStdout: "",
    stderrPresent: false,
  },
  {
    name: "count no match status",
    args: ["-c", "-e", "absent"],
    stdin: "hit\n",
    expectedExit: 1,
    expectedStdout: "0\n",
    stderrPresent: false,
  },
  {
    name: "invalid regex status",
    args: ["-E", "-e", "["],
    expectedExit: 2,
    expectedStdout: "",
    stderrPresent: true,
  },
  {
    name: "missing explicit pattern status",
    args: ["-e"],
    expectedExit: 2,
    expectedStdout: "",
    stderrPresent: true,
  },
  {
    name: "missing file status",
    args: ["-e", "hit", "absent-file"],
    expectedExit: 2,
    expectedStdout: "",
    stderrPresent: true,
  },
  {
    name: "quiet success takes priority over file error",
    args: ["-q", "-e", "hit", "absent-file", "first"],
    files: { first: "hit\n" },
    expectedExit: 0,
    expectedStdout: "",
    stderrPresent: true,
  },
  {
    name: "non quiet error takes priority over match",
    args: ["-h", "-e", "hit", "absent-file", "first"],
    files: { first: "hit\n" },
    expectedExit: 2,
    expectedStdout: "hit\n",
    stderrPresent: true,
  },
  {
    name: "closed stdout returns error status 2",
    args: ["-e", "hit"],
    stdin: "hit\n",
    closeStdout: true,
    expectedExit: 2,
    stderrPresent: true,
  },
  {
    name: "alias /bin/grep executes cleanly",
    executable: "/bin/grep",
    args: ["-n", "needle"],
    stdin: "miss\nneedle\n",
    expectedExit: 0,
    expectedStdout: "2:needle\n",
    stderrPresent: false,
  },
]

const realWorldCases: readonly GrepCase[] = [
  {
    name: "-o prints every match per line with line numbers",
    args: ["-noE", "[0-9]+"],
    stdin: "a12b34\nnone\nc567\n",
    expectedExit: 0,
    expectedStdout: "1:12\n1:34\n3:567\n",
    stderrPresent: false,
  },
  {
    name: "-l and -L select matching and non-matching files",
    args: ["-l", "needle", "a.txt", "b.txt", "c.txt"],
    files: { "a.txt": "needle\n", "b.txt": "nope\n", "c.txt": "needle\n" },
    expectedExit: 0,
    expectedStdout: "a.txt\nc.txt\n",
    stderrPresent: false,
  },
  {
    name: "-L selects files without matches (mixed files -> exit 0)",
    args: ["-L", "needle", "a.txt", "b.txt", "c.txt"],
    files: { "a.txt": "needle\n", "b.txt": "nope\n", "c.txt": "needle\n" },
    expectedExit: 0,
    expectedStdout: "b.txt\n",
    stderrPresent: false,
  },
  {
    name: "-L single unmatched file prints filename and exits 1 (GNU semantics)",
    args: ["-L", "needle", "b.txt"],
    files: { "b.txt": "nope\n" },
    expectedExit: 1,
    expectedStdout: "b.txt\n",
    stderrPresent: false,
  },
  {
    name: "-L single matched file prints nothing and exits 0 (GNU semantics)",
    args: ["-L", "needle", "a.txt"],
    files: { "a.txt": "needle\n" },
    expectedExit: 0,
    expectedStdout: "",
    stderrPresent: false,
  },
  {
    name: "-A and -B context with group separator",
    args: ["-B1", "-A1", "hit"],
    stdin: "1\nhit-a\n3\n4\n5\nhit-b\n7\n",
    expectedExit: 0,
    expectedStdout: "1\nhit-a\n3\n--\n5\nhit-b\n7\n",
    stderrPresent: false,
  },
  {
    name: "-C context symmetric lines",
    args: ["-C", "1", "-n", "target"],
    stdin: "a\nb\ntarget\nd\ne\n",
    expectedExit: 0,
    expectedStdout: "2-b\n3:target\n4-d\n",
    stderrPresent: false,
  },
  {
    name: "-w whole-word match retries later in line",
    args: ["-w", "foo"],
    stdin: "foobar foo\nfoobar\n_foo\nfoo_bar\nbar-foo!\n",
    expectedExit: 0,
    expectedStdout: "foobar foo\nbar-foo!\n",
    stderrPresent: false,
  },
  {
    name: "-x whole-line match",
    args: ["-x", "exact"],
    stdin: "exact\nexact2\n exact\n",
    expectedExit: 0,
    expectedStdout: "exact\n",
    stderrPresent: false,
  },
  {
    name: "-m stops after max count",
    args: ["-m", "2", "hit"],
    stdin: "hit1\nhit2\nhit3\n",
    expectedExit: 0,
    expectedStdout: "hit1\nhit2\n",
    stderrPresent: false,
  },
  {
    name: "-f reads patterns from file",
    args: ["-f", "pats.txt", "data.txt"],
    files: { "pats.txt": "alpha\ngamma\n", "data.txt": "alpha\nbeta\ngamma\n" },
    expectedExit: 0,
    expectedStdout: "alpha\ngamma\n",
    stderrPresent: false,
  },
  {
    name: "directory operand without -r reports Is a directory (EISDIR)",
    args: ["needle", "sub"],
    files: { "sub/a.txt": "needle\n" },
    expectedExit: 2,
    expectedStdout: "",
    stderrIncludes: "Is a directory",
  },
  {
    name: "-d skip ignores directory without error",
    args: ["-d", "skip", "needle", "sub"],
    files: { "sub/a.txt": "needle\n" },
    expectedExit: 1,
    expectedStdout: "",
    stderrPresent: false,
  },
  {
    name: "-r with --include and --exclude-dir",
    args: ["-rn", "--include=*.ts", "--exclude-dir=node_modules", "error", "src"],
    files: {
      "src/app.ts": "const ok = 1;\nthrow error;\n",
      "src/readme.md": "error in docs\n",
      "src/node_modules/pkg.ts": "error in dep\n",
      "src/nested/util.ts": "return error;\n",
    },
    expectedExit: 0,
    expectedStdoutLinesSorted: ["src/app.ts:2:throw error;", "src/nested/util.ts:1:return error;"],
    stderrPresent: false,
  },
  {
    name: "-r skips internal symlinks while -R follows them",
    args: ["-r", "needle", "tree"],
    files: { "tree/a.txt": "needle\n", "tree/sub/b.txt": "needle\n" },
    symlinks: { "tree/file-link": "a.txt", "tree/dir-link": "sub" },
    expectedExit: 0,
    expectedStdoutLinesSorted: ["tree/a.txt:needle", "tree/sub/b.txt:needle"],
    stderrPresent: false,
  },
  {
    name: "-r follows explicit command-line symlink operand",
    args: ["-r", "needle", "tree/dir-link"],
    files: { "tree/sub/b.txt": "needle\n" },
    symlinks: { "tree/dir-link": "sub" },
    expectedExit: 0,
    expectedStdout: "tree/dir-link/b.txt:needle\n",
    stderrPresent: false,
  },
  {
    name: "-R follows internal file and directory symlinks",
    args: ["-R", "needle", "tree"],
    files: { "tree/a.txt": "needle\n", "tree/sub/b.txt": "needle\n" },
    symlinks: { "tree/file-link": "a.txt", "tree/dir-link": "sub" },
    expectedExit: 0,
    expectedStdoutLinesSorted: [
      "tree/a.txt:needle",
      "tree/sub/b.txt:needle",
      "tree/file-link:needle",
      "tree/dir-link/b.txt:needle",
    ],
    stderrPresent: false,
  },
  {
    name: "binary file reports Binary file matches by default",
    args: ["needle", "bin.dat"],
    files: { "bin.dat": Uint8Array.from([0x61, 0x00, ...encoder.encode("needle\n")]) },
    expectedExit: 0,
    expectedStdout: "Binary file bin.dat matches\n",
    stderrPresent: false,
  },
  {
    name: "-I skips binary files",
    args: ["-I", "needle", "bin.dat"],
    files: { "bin.dat": Uint8Array.from([0x61, 0x00, ...encoder.encode("needle\n")]) },
    expectedExit: 1,
    expectedStdout: "",
    stderrPresent: false,
  },
  {
    name: "-aF matches fixed string after embedded NUL bytes",
    args: ["-aF", "needle", "bin.dat"],
    files: { "bin.dat": Uint8Array.from([0x61, 0x00, ...encoder.encode("needle\n")]) },
    expectedExit: 0,
    expectedStdout: "a\0needle\n",
    stderrPresent: false,
  },
  {
    name: "-aE matches regex after embedded NUL bytes",
    args: ["-aE", "nee[d]le", "bin.dat"],
    files: { "bin.dat": Uint8Array.from([0x61, 0x00, ...encoder.encode("needle\n")]) },
    expectedExit: 0,
    expectedStdout: "a\0needle\n",
    stderrPresent: false,
  },
  {
    name: "-aE spanning embedded NUL byte follows documented musl regex segment boundary",
    args: ["-aE", "a.b", "bin.dat"],
    files: { "bin.dat": Uint8Array.from([0x61, 0x00, 0x62, 0x0a]) },
    expectedExit: 1,
    expectedStdout: "",
    stderrPresent: false,
  },
  {
    name: "-Fi folds non-ASCII UTF-8 characters under LC_ALL=C.UTF-8",
    args: ["-Fi", "ä"],
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
    stdin: "Ä\n",
    expectedExit: 0,
    expectedStdout: "Ä\n",
    stderrPresent: false,
  },
  {
    name: "-Fi stays byte-wise under LC_ALL=C",
    args: ["-Fi", "ä"],
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    stdin: "Ä\n",
    expectedExit: 1,
    expectedStdout: "",
    stderrPresent: false,
  },
  {
    name: "-oFi emits the full multibyte UTF-8 span for U+017F long s",
    args: ["-oFi", "s"],
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
    stdin: "ſ\n",
    expectedExit: 0,
    expectedStdout: "ſ\n",
    stderrPresent: false,
  },
  {
    name: "-Fi folds dotless i under LC_ALL=C.UTF-8 and rejects non-towupper pairs",
    args: ["-Fi", "i"],
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
    stdin: "ı\nİ\n",
    expectedExit: 0,
    expectedStdout: "ı\n",
    stderrPresent: false,
  },
  {
    name: "-Fi rejects Kelvin sign for k under LC_ALL=C.UTF-8 matching GNU grep",
    args: ["-Fi", "k"],
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
    stdin: "K\n",
    expectedExit: 1,
    expectedStdout: "",
    stderrPresent: false,
  },
  {
    name: "-cl suppresses counts and prints matching filenames only",
    args: ["-cl", "hit", "a.txt", "b.txt"],
    files: { "a.txt": "hit\nhit\n", "b.txt": "miss\n" },
    expectedExit: 0,
    expectedStdout: "a.txt\n",
    stderrPresent: false,
  },
  {
    name: "-cL suppresses counts and prints non-matching filenames only",
    args: ["-cL", "hit", "a.txt", "b.txt"],
    files: { "a.txt": "hit\n", "b.txt": "miss\n" },
    expectedExit: 0,
    expectedStdout: "b.txt\n",
    stderrPresent: false,
  },
  {
    name: "-oE with empty alternation branch keeps non-empty matches on regex path",
    args: ["-oE", "a|"],
    stdin: "a\nb\n",
    expectedExit: 0,
    expectedStdout: "a\n",
    stderrPresent: false,
  },
  {
    name: "-oE with leading empty alternation branch keeps non-empty matches",
    args: ["-oE", "|a"],
    stdin: "a\nb\n",
    expectedExit: 0,
    expectedStdout: "a\n",
    stderrPresent: false,
  },
  {
    name: "-wE with empty alternation branch preserves non-word line matches",
    args: ["-wE", "a|"],
    stdin: "!\na\n",
    expectedExit: 0,
    expectedStdout: "!\na\n",
    stderrPresent: false,
  },
  {
    name: "--exclude matches directory-qualified explicit file operand",
    args: ["--exclude=dir/file", "hit", "dir/file"],
    files: { "dir/file": "hit\n" },
    expectedExit: 1,
    expectedStdout: "",
    stderrPresent: false,
  },
  {
    name: "--include matches directory-qualified explicit file operand",
    args: ["--include=dir/file", "hit", "dir/file"],
    files: { "dir/file": "hit\n" },
    expectedExit: 0,
    expectedStdout: "hit\n",
    stderrPresent: false,
  },
  {
    name: "--exclude wildcard matches directory-qualified explicit file operand",
    args: ["--exclude=dir/*", "hit", "dir/file"],
    files: { "dir/file": "hit\n" },
    expectedExit: 1,
    expectedStdout: "",
    stderrPresent: false,
  },
  {
    name: "-r --exclude matches directory-qualified explicit file operand at FTS_ROOTLEVEL",
    args: ["-r", "--exclude=dir/file", "hit", "dir/file"],
    files: { "dir/file": "hit\n" },
    expectedExit: 1,
    expectedStdout: "",
    stderrPresent: false,
  },
  {
    name: "-r --include matches directory-qualified explicit file operand at FTS_ROOTLEVEL",
    args: ["-r", "--include=dir/file", "hit", "dir/file"],
    files: { "dir/file": "hit\n" },
    expectedExit: 0,
    expectedStdout: "dir/file:hit\n",
    stderrPresent: false,
  },
  {
    name: "--exclude still reports missing explicit operand as status 2 (non-recursive)",
    args: ["--exclude=missing*", "hit", "missing.txt", "good.txt"],
    files: { "good.txt": "hit\n" },
    expectedExit: 2,
    expectedStdout: "good.txt:hit\n",
    stderrIncludes: "missing.txt",
  },
  {
    name: "-r --exclude still reports missing explicit operand as status 2",
    args: ["-r", "--exclude=missing*", "hit", "missing.txt", "good.txt"],
    files: { "good.txt": "hit\n" },
    expectedExit: 2,
    expectedStdout: "good.txt:hit\n",
    stderrIncludes: "missing.txt",
  },
  {
    name: "-r preserves explicit stdin operand -",
    args: ["-r", "hit", "-"],
    stdin: "hit\n",
    expectedExit: 0,
    expectedStdout: "(standard input):hit\n",
    stderrPresent: false,
  },
  {
    name: "-rH reads stdin for literal - even when a directory named - exists",
    args: ["-rH", "hit", "-"],
    files: { "-/a.txt": "hit dir\n" },
    stdin: "hit stdin\n",
    expectedExit: 0,
    expectedStdout: "(standard input):hit stdin\n",
    stderrPresent: false,
  },
  {
    name: "-rH --include reads stdin for literal - even when a file named - exists",
    args: ["-rH", "--include=*.txt", "hit", "-"],
    files: { "-": "hit file\n" },
    stdin: "hit stdin\n",
    expectedExit: 0,
    expectedStdout: "(standard input):hit stdin\n",
    stderrPresent: false,
  },
  {
    name: "-rH preserves operand order around explicit - stdin operand",
    args: ["-rH", "hit", "a.txt", "-", "b.txt"],
    files: { "a.txt": "hit a\n", "b.txt": "hit b\n" },
    stdin: "hit stdin\n",
    expectedExit: 0,
    expectedStdout: "a.txt:hit a\n(standard input):hit stdin\nb.txt:hit b\n",
    stderrPresent: false,
  },
  {
    name: "--include matches basename of explicit directory operand ending with /",
    args: ["--include=dir", "hit", "outer/dir/"],
    files: { "outer/dir/a.txt": "hit\n" },
    expectedExit: 2,
    expectedStdout: "",
    stderrIncludes: "Is a directory",
  },
  {
    name: "--include with trailing slash matches explicit directory operand ending with /",
    args: ["--include=dir/", "hit", "outer/dir/"],
    files: { "outer/dir/a.txt": "hit\n" },
    expectedExit: 2,
    expectedStdout: "",
    stderrIncludes: "Is a directory",
  },
]

async function proveQuietEarlyBail(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/quiet-bail/tree")
  await session.filesystem.writeFile("/quiet-bail/hit.txt", "hit\n")
  await session.filesystem.writeFile("/quiet-bail/tree/a.txt", "hit\n")
  await session.filesystem.writeFile("/quiet-bail/tree/b.txt", "miss\n")
  const silent = async (label: string, request: LaunchRequest) => {
    const result = await bounded(label, session.exec(request))
    assert.deepEqual(result.exit, { kind: "exited", code: 0, status: 0 }, label)
    assert.equal(decoder.decode(result.stdout), "", label)
    assert.equal(decoder.decode(result.stderr), "", label)
  }
  await silent(
    "quiet stops before open stdin",
    grepRequest(["-q", "hit", "/quiet-bail/hit.txt", "-"], { stdin: openInput().stdin }),
  )
  const input = openInput()
  const listed = silent(
    "-L stops reading open stdin on first match",
    grepRequest(["-L", "hit"], { stdin: input.stdin }),
  )
  await input.write("hit\n")
  await listed
  await silent(
    "quiet stops before later missing operand",
    grepRequest(["-q", "hit", "/quiet-bail/hit.txt", "/quiet-bail/absent.txt"]),
  )
  await silent(
    "quiet recursive stops cleanly on first matching file",
    grepRequest(["-qr", "hit", "/quiet-bail/tree"]),
  )
}

async function proveBrokenStdoutPipe(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.writeFile("/broken-pipe-large.txt", "hit payload line\n".repeat(4000))
  const scenarios = [
    { label: "single-line broken pipe", args: ["-e", "hit"], stdin: "hit\n" },
    {
      label: "multi-line mid-stream broken pipe",
      args: ["-e", "hit", "/broken-pipe-large.txt"],
      stdin: "",
    },
  ] as const
  const redirects = [{ kind: RedirectKind.BROKEN_PIPE, fd: 1 }]
  for (const { label, args, stdin } of scenarios) {
    const request = grepRequest(args, { stdin, redirects })
    const result = await bounded(label, session.exec(request))
    const stderr = decoder.decode(result.stderr)
    assert.equal(
      result.exit.status,
      141,
      `${label}: expected status 141, got ${JSON.stringify(result.exit)} stderr=${JSON.stringify(stderr)}`,
    )
    assert.equal(stderr, "", `${label}: stderr must be empty`)
  }
}

async function proveRuntimeProcCwd(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/review/café/sub")
  await session.filesystem.writeFile("/file", "root-hit\n")
  await session.filesystem.writeFile("/review/file", "review-hit\n")
  await session.filesystem.writeFile("/review/café/sub/item.txt", "utf8-hit\n")
  const cases: readonly {
    readonly label: string
    readonly cwd: string
    readonly env: Record<string, string>
    readonly args: readonly string[]
    readonly expectedStdout: string
  }[] = [
    {
      label: "PWD unset uses shared runtime_fs.getcwd",
      cwd: "/review",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      args: ["hit", "file"],
      expectedStdout: "review-hit\n",
    },
    {
      label: "PWD=/ still uses shared runtime_fs.getcwd /review",
      cwd: "/review",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", PWD: "/" },
      args: ["hit", "file"],
      expectedStdout: "review-hit\n",
    },
    {
      label: "stale PWD=/absent does not break absolute operand",
      cwd: "/review",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", PWD: "/absent" },
      args: ["hit", "/review/file"],
      expectedStdout: "review-hit\n",
    },
    {
      label: "stale PWD=/absent still resolves relative operand against /review",
      cwd: "/review",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", PWD: "/absent" },
      args: ["hit", "file"],
      expectedStdout: "review-hit\n",
    },
    {
      label: "recursive relative search in UTF-8 non-root cwd ignores absent PWD",
      cwd: "/review/café",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      args: ["-r", "hit", "sub"],
      expectedStdout: "sub/item.txt:utf8-hit\n",
    },
    {
      label: "recursive relative search in UTF-8 non-root cwd ignores forged PWD=/",
      cwd: "/review/café",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", PWD: "/" },
      args: ["-r", "hit", "sub"],
      expectedStdout: "sub/item.txt:utf8-hit\n",
    },
  ]
  for (const entry of cases) {
    const { label, args, cwd, env } = entry
    const result = await bounded(label, session.exec(grepRequest(args, { cwd, env })))
    const stderr = decoder.decode(result.stderr)
    assert.deepEqual(
      result.exit,
      { kind: "exited", code: 0, status: 0 },
      `${label}: stderr=${JSON.stringify(stderr)}`,
    )
    assert.equal(decoder.decode(result.stdout), entry.expectedStdout, label)
    assert.equal(stderr, "", label)
  }
}

async function proveDevFd7(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.writeFile("/seven.txt", "one\ntwo\n")
  const request = grepRequest(["tw", "/dev/fd/7"], {
    redirects: [{ kind: RedirectKind.PIPE, fd: 7, path: "/seven.txt" }],
  })
  const result = await bounded("/dev/fd/7", session.exec(request))
  assert.deepEqual(result.exit, { kind: "exited", code: 0, status: 0 })
  assert.equal(decoder.decode(result.stdout), "two\n")
  assert.equal(decoder.decode(result.stderr), "")
}

async function runCaseBatch(
  session: FamilyAcceptanceSession,
  cases: readonly GrepCase[],
  indexOffset: number,
): Promise<void> {
  for (const [index, fixture] of cases.entries()) {
    await runCase(session, fixture, indexOffset + index)
  }
}

test("FreeBSD grep WASI binary passes core usage cases, real-world flags, EISDIR, symlinks, and /dev/fd/N", async () => {
  const runtime = createRuntime({
    programs: { onDemand: [grep] },
  })
  try {
    await bounded("grep catalog ready", runtime.programs.ready)
    await runFamilyAcceptance({
      runtime,
      packages: [],
      launcher: launcherPackage(),
      cases: [
        grepLinuxCases,
        {
          name: "core grep usage contract",
          family: "grep",
          run: (session) => runCaseBatch(session, coreCases, 0),
        },
        {
          name: "real-world FreeBSD grep options, recursion, symlinks, EISDIR, binary",
          family: "grep",
          run: (session) => runCaseBatch(session, realWorldCases, coreCases.length),
        },
        {
          name: "forwarded /dev/fd/7 descriptor",
          family: "grep",
          run: proveDevFd7,
        },
        {
          name: "broken stdout pipe exits 141 silently",
          family: "grep",
          run: proveBrokenStdoutPipe,
        },
        {
          name: "runtime_fs.getcwd overrides missing or stale PWD",
          family: "grep",
          run: proveRuntimeProcCwd,
        },
        {
          name: "quiet mode stops before later operands and open stdin",
          family: "grep",
          run: proveQuietEarlyBail,
        },
      ],
    })
  } finally {
    await runtime.dispose()
  }
}, 90_000)

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

const WasiErrno = {
  SUCCESS: 0,
  BADF: 8,
  IO: 29,
  SPIPE: 70,
} as const

const WasiFileType = {
  CHARACTER_DEVICE: 2,
} as const

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`proc_exit(${code})`)
  }
}

function runDirectGrepWithFaultyStdin(
  bytes: Uint8Array<ArrayBuffer>,
  args: readonly string[],
  payload: Uint8Array,
  errno: number,
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const argvBytes = ["grep"].concat(args).map((item) => encoder.encode(`${item}\0`))
  const envBytes = ["PATH=/usr/bin:/bin", "LC_ALL=C"].map((item) => encoder.encode(`${item}\0`))
  const stdoutChunks: Uint8Array[] = []
  const stderrChunks: Uint8Array[] = []
  let stdinOffset = 0
  let memory: WebAssembly.Memory | undefined
  const view = () => {
    if (!memory) throw new Error("grep memory unavailable")
    return { u8: new Uint8Array(memory.buffer), dv: new DataView(memory.buffer) }
  }

  const wasiPreview1: Record<string, WebAssembly.ImportValue> = {
    args_sizes_get: (countPtr: number, bufSizePtr: number) => {
      const { dv } = view()
      dv.setUint32(countPtr, argvBytes.length, true)
      dv.setUint32(
        bufSizePtr,
        argvBytes.reduce((sum, entry) => sum + entry.byteLength, 0),
        true,
      )
      return WasiErrno.SUCCESS
    },
    args_get: (argvPtr: number, bufPtr: number) => {
      const { u8, dv } = view()
      let cursor = bufPtr
      for (const [index, entry] of argvBytes.entries()) {
        dv.setUint32(argvPtr + index * 4, cursor, true)
        u8.set(entry, cursor)
        cursor += entry.byteLength
      }
      return WasiErrno.SUCCESS
    },
    environ_sizes_get: (countPtr: number, bufSizePtr: number) => {
      const { dv } = view()
      dv.setUint32(countPtr, envBytes.length, true)
      dv.setUint32(
        bufSizePtr,
        envBytes.reduce((sum, entry) => sum + entry.byteLength, 0),
        true,
      )
      return WasiErrno.SUCCESS
    },
    environ_get: (envPtr: number, bufPtr: number) => {
      const { u8, dv } = view()
      let cursor = bufPtr
      for (const [index, entry] of envBytes.entries()) {
        dv.setUint32(envPtr + index * 4, cursor, true)
        u8.set(entry, cursor)
        cursor += entry.byteLength
      }
      return WasiErrno.SUCCESS
    },
    fd_prestat_get: () => WasiErrno.BADF,
    fd_prestat_dir_name: () => WasiErrno.BADF,
    fd_fdstat_get: (fd: number, statPtr: number) => {
      if (fd < 0 || fd > 2) return WasiErrno.BADF
      const { u8, dv } = view()
      u8.fill(0, statPtr, statPtr + 24)
      u8[statPtr] = WasiFileType.CHARACTER_DEVICE
      dv.setBigUint64(statPtr + 8, 0xffffffffffffffffn, true)
      dv.setBigUint64(statPtr + 16, 0xffffffffffffffffn, true)
      return WasiErrno.SUCCESS
    },
    fd_filestat_get: (fd: number, statPtr: number) => {
      if (fd < 0 || fd > 2) return WasiErrno.BADF
      const { u8 } = view()
      u8.fill(0, statPtr, statPtr + 64)
      u8[statPtr + 16] = WasiFileType.CHARACTER_DEVICE
      return WasiErrno.SUCCESS
    },
    fd_read: (fd: number, iovsPtr: number, iovsLen: number, nreadPtr: number) => {
      if (fd !== 0) return WasiErrno.BADF
      if (stdinOffset >= payload.length) return errno
      const { u8, dv } = view()
      let total = 0
      for (let i = 0; i < iovsLen; i += 1) {
        if (stdinOffset >= payload.length) break
        const ptr = dv.getUint32(iovsPtr + i * 8, true)
        const len = dv.getUint32(iovsPtr + i * 8 + 4, true)
        const take = Math.min(len, payload.length - stdinOffset)
        u8.set(payload.subarray(stdinOffset, stdinOffset + take), ptr)
        stdinOffset += take
        total += take
      }
      dv.setUint32(nreadPtr, total, true)
      return WasiErrno.SUCCESS
    },
    fd_write: (fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number) => {
      if (fd !== 1 && fd !== 2) return WasiErrno.BADF
      const { u8, dv } = view()
      let total = 0
      for (let i = 0; i < iovsLen; i += 1) {
        const ptr = dv.getUint32(iovsPtr + i * 8, true)
        const len = dv.getUint32(iovsPtr + i * 8 + 4, true)
        const chunk = u8.slice(ptr, ptr + len)
        if (fd === 1) stdoutChunks.push(chunk)
        else stderrChunks.push(chunk)
        total += len
      }
      dv.setUint32(nwrittenPtr, total, true)
      return WasiErrno.SUCCESS
    },
    fd_close: () => WasiErrno.SUCCESS,
    fd_seek: () => WasiErrno.SPIPE,
    fd_fdstat_set_flags: () => WasiErrno.SUCCESS,
    clock_time_get: (_id: number, _prec: bigint, outPtr: number) => {
      view().dv.setBigUint64(outPtr, 0n, true)
      return WasiErrno.SUCCESS
    },
    proc_exit: (code: number) => {
      throw new ExitSignal(code)
    },
  }

  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {}
  const module = new WebAssembly.Module(bytes)
  for (const desc of WebAssembly.Module.imports(module)) {
    imports[desc.module] ??= {}
    if (desc.module === "wasi_snapshot_preview1" && desc.name in wasiPreview1) {
      imports[desc.module]![desc.name] = wasiPreview1[desc.name]!
      continue
    }
    if (desc.kind === "global") {
      imports[desc.module]![desc.name] = new WebAssembly.Global({ value: "i32", mutable: true }, 0)
      continue
    }
    if (desc.kind === "function") {
      imports[desc.module]![desc.name] = () => 0
    }
  }

  const own = memoryForProgram(bytes)
  if (own) imports.env = { memory: own }
  const instance = new WebAssembly.Instance(module, imports)
  memory = instance.exports.memory as WebAssembly.Memory
  let status = 0
  try {
    ;(instance.exports._start as () => void)()
  } catch (error) {
    if (error instanceof ExitSignal) status = error.code
    else throw error
  }
  return {
    status,
    stdout: decoder.decode(concatChunks(stdoutChunks)),
    stderr: decoder.decode(concatChunks(stderrChunks)),
  }
}

test("mid-stream stdin read failure reports error status 2 and preserves -q match precedence", () => {
  const bytes = readFileSync(new URL("../dist/grep.wasm", import.meta.url))
  const hitPayload = encoder.encode("hit\n".repeat(10_000))
  const missPayload = encoder.encode("miss\n".repeat(8_000))

  const countResult = runDirectGrepWithFaultyStdin(bytes, ["-c", "hit"], hitPayload, WasiErrno.IO)
  assert.equal(countResult.status, 2, `count stderr=${JSON.stringify(countResult.stderr)}`)
  assert.ok(
    countResult.stderr.includes("I/O error"),
    `expected I/O error diagnostic, got ${JSON.stringify(countResult.stderr)}`,
  )

  const quietResult = runDirectGrepWithFaultyStdin(bytes, ["-q", "hit"], hitPayload, WasiErrno.IO)
  assert.equal(quietResult.status, 0)
  assert.equal(quietResult.stdout, "")
  assert.equal(quietResult.stderr, "")

  const filesWithoutMatchMatched = runDirectGrepWithFaultyStdin(
    bytes,
    ["-L", "hit"],
    hitPayload,
    WasiErrno.IO,
  )
  assert.equal(filesWithoutMatchMatched.status, 0)
  assert.equal(filesWithoutMatchMatched.stdout, "")
  assert.equal(filesWithoutMatchMatched.stderr, "")

  const filesWithoutMatch = runDirectGrepWithFaultyStdin(
    bytes,
    ["-L", "hit"],
    missPayload,
    WasiErrno.IO,
  )
  assert.equal(filesWithoutMatch.status, 2, `-L stderr=${JSON.stringify(filesWithoutMatch.stderr)}`)
  assert.equal(filesWithoutMatch.stdout, "")
  assert.ok(
    filesWithoutMatch.stderr.includes("I/O error"),
    `expected I/O error diagnostic, got ${JSON.stringify(filesWithoutMatch.stderr)}`,
  )
})

interface ParityVector {
  readonly label: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly expectedExit: number
  readonly expectedStdout: string
  readonly stderrIncludes?: string
}

const parityFiles: Readonly<Record<string, string>> = {
  f: "one\ntwo\none\n",
  u: "ſ\n",
  dotless: "ı\n",
  umlaut: "Ä\n",
  turkish: "İ\n",
  kelvin: "K\n",
  "visible.txt": "dotval\n",
  ".hidden": "dotval\n",
  "dir/file": "fval\n",
  "outer/dir/file.txt": "fval\n",
}

const parityVectors: readonly ParityVector[] = [
  {
    label: "-raH --include=dir* matches intermediate suffix of explicit operand",
    args: ["-raH", "--include=dir*", "fval", "outer/dir/file.txt"],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 0,
    expectedStdout: "outer/dir/file.txt:fval\n",
  },
  {
    label: "-raH --exclude=dir* excludes intermediate suffix of explicit operand",
    args: ["-raH", "--exclude=dir*", "fval", "outer/dir/file.txt"],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 1,
    expectedStdout: "",
  },
  {
    label: "-raH --exclude=missing* still reports missing explicit operand with status 2",
    args: ["-raH", "--exclude=missing*", "one", "missing.txt", "f"],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 2,
    expectedStdout: "f:one\nf:one\n",
    stderrIncludes: "missing.txt",
  },
  {
    label: "-raH --exclude=dir* filters explicit file operand by full path",
    args: ["-raH", "--exclude=dir*", "fval", "dir/file"],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 1,
    expectedStdout: "",
  },
  {
    label: "-raH --include=dir* includes explicit file operand by full path",
    args: ["-raH", "--include=dir*", "fval", "dir/file"],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 0,
    expectedStdout: "dir/file:fval\n",
  },
  {
    label: "-raH --include=*.txt excludes non-matching explicit file operand",
    args: ["-raH", "--include=*.txt", "fval", "dir/file"],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 1,
    expectedStdout: "",
  },
  {
    label: "-raH --include=file includes explicit file operand by basename",
    args: ["-raH", "--include=file", "fval", "dir/file"],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 0,
    expectedStdout: "dir/file:fval\n",
  },
  {
    label: "-raH --exclude=.* excludes ./-prefixed explicit file operand",
    args: ["-raH", "--exclude=.*", "fval", "./dir/file"],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 1,
    expectedStdout: "",
  },
  {
    label: "-raH --exclude=.* matches basename only and keeps visible files",
    args: ["-raH", "--exclude=.*", "dotval", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 0,
    expectedStdout: "./visible.txt:dotval\n",
  },
  {
    label: "-raH --include=.* matches dotfiles only by basename",
    args: ["-raH", "--include=.*", "dotval", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 0,
    expectedStdout: "./.hidden:dotval\n",
  },
  {
    label: "-raclF suppresses counts and prints matching filename",
    args: ["-raclF", "one", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 0,
    expectedStdout: "./f\n",
  },
  {
    label: "-ralcF matches regardless of flag order",
    args: ["-ralcF", "one", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 0,
    expectedStdout: "./f\n",
  },
  {
    label: "-raHFi folds long s under LC_ALL=C.UTF-8",
    args: ["-raHFi", "s", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C.UTF-8" },
    expectedExit: 0,
    expectedStdout: "./u:ſ\n",
  },
  {
    label: "-raHi literal BRE folds long s under LC_ALL=C.UTF-8",
    args: ["-raHi", "s", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C.UTF-8" },
    expectedExit: 0,
    expectedStdout: "./u:ſ\n",
  },
  {
    label: "-raHiE literal ERE folds long s under LC_ALL=C.UTF-8",
    args: ["-raHiE", "s", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C.UTF-8" },
    expectedExit: 0,
    expectedStdout: "./u:ſ\n",
  },
  {
    label: "-raHiE literal ERE alternation folds long s under LC_ALL=C.UTF-8",
    args: ["-raHiE", "s|nomatch", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C.UTF-8" },
    expectedExit: 0,
    expectedStdout: "./u:ſ\n",
  },
  {
    label: "-raHFi folds dotless i under LC_ALL=C.UTF-8 without matching U+0130",
    args: ["-raHFi", "i", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C.UTF-8" },
    expectedExit: 0,
    expectedStdout: "./dotless:ı\n",
  },
  {
    label: "-raHFi does not match Kelvin sign for k under LC_ALL=C.UTF-8",
    args: ["-raHFi", "k", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C.UTF-8" },
    expectedExit: 1,
    expectedStdout: "",
  },
  {
    label: "-raHFi stays ASCII-only under LC_ALL=C",
    args: ["-raHFi", "s", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C" },
    expectedExit: 1,
    expectedStdout: "",
  },
  {
    label: "-raHFi defaults to C locale when locale variables are unset",
    args: ["-raHFi", "s", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity" },
    expectedExit: 1,
    expectedStdout: "",
  },
  {
    label: "-raHFi non-ASCII pattern falls back cleanly and matches under C.UTF-8",
    args: ["-raHFi", "ä", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C.UTF-8" },
    expectedExit: 0,
    expectedStdout: "./umlaut:Ä\n",
  },
]

interface ParityResult {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

async function runParityVector(
  session: FamilyAcceptanceSession,
  vector: (typeof parityVectors)[number],
): Promise<ParityResult> {
  const request = grepRequest(vector.args, { cwd: "/parity", env: vector.env })
  const outcome = await bounded(vector.label, session.exec(request))
  assert.ok(outcome.exit.status !== null, `${vector.label}: missing exit status`)
  return {
    status: outcome.exit.status,
    stdout: decoder.decode(outcome.stdout),
    stderr: decoder.decode(outcome.stderr),
  }
}

async function runAllParityVectors(
  session: FamilyAcceptanceSession,
  results: ParityResult[],
): Promise<void> {
  await session.filesystem.mkdirp("/parity")
  await writeFixtureFiles(session, "/parity", parityFiles)
  for (const vector of parityVectors) {
    results.push(await runParityVector(session, vector))
  }
}

async function collectParityResults(): Promise<readonly ParityResult[]> {
  const results: ParityResult[] = []
  const runtime = createRuntime({
    programs: { onDemand: [grep] },
  })
  try {
    await bounded("parity catalog ready", runtime.programs.ready)
    await runFamilyAcceptance({
      runtime,
      packages: [],
      launcher: launcherPackage(),
      cases: [
        {
          name: "parity vectors",
          family: "grep",
          run: (session) => runAllParityVectors(session, results),
        },
      ],
    })
  } finally {
    await runtime.dispose()
  }
  return results
}

test("FreeBSD grep WASI preserves recursive text-mode results", async () => {
  const results = await collectParityResults()
  for (const [index, vector] of parityVectors.entries()) {
    const result = results[index]!
    assert.equal(result.status, vector.expectedExit, vector.label)
    assert.equal(result.stdout, vector.expectedStdout, vector.label)
    if (vector.stderrIncludes !== undefined) {
      assert.ok(result.stderr.includes(vector.stderrIncludes), result.stderr)
      continue
    }
    assert.equal(result.stderr, "", vector.label)
  }
}, 90_000)
