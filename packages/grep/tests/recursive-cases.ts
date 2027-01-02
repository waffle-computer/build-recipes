interface ParityVector {
  readonly label: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly expectedExit: number
  readonly expectedStdout: string
  readonly stderrIncludes?: string
}

export const parityFiles: Readonly<Record<string, string>> = {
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

export const parityVectors: readonly ParityVector[] = [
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
    label: "-raHFi uses musl's default UTF-8 locale when locale variables are unset",
    args: ["-raHFi", "s", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity" },
    expectedExit: 0,
    expectedStdout: "./u:ſ\n",
  },
  {
    label: "-raHFi non-ASCII pattern falls back cleanly and matches under C.UTF-8",
    args: ["-raHFi", "ä", "."],
    env: { PATH: "/usr/bin:/bin", PWD: "/parity", LC_ALL: "C.UTF-8" },
    expectedExit: 0,
    expectedStdout: "./umlaut:Ä\n",
  },
]
