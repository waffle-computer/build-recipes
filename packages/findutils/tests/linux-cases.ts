import {
  CASE_ENVIRONMENT,
  CASE_FOLDER,
  type Fixture,
  type LinuxCase,
  type LinuxCommand,
} from "../../../tools/acceptance/linux-cases.ts"

type Files = Readonly<Record<string, Fixture>>
type Arguments = readonly string[]

const UTF8 = { LC_ALL: "C.UTF-8" } as const
const EXECUTABLE = 0o755

const find = (...args: Arguments): LinuxCommand => ({ argv: ["find", ...args] })
const xargs = (stdin: string | Uint8Array, ...args: Arguments): LinuxCommand => ({
  argv: ["xargs", ...args],
  stdin,
})
const inUtf8 = (command: LinuxCommand): LinuxCommand => ({ ...command, env: UTF8 })
const withEnv = (env: LinuxCommand["env"], ...commands: readonly LinuxCommand[]) =>
  commands.map((command) => ({ ...command, env }))
/** Tests these paths themselves, in this order. A folder's own order is the filesystem's. */
const among =
  (...paths: Arguments) =>
  (...expression: Arguments) =>
    find(...paths, "-maxdepth", "0", ...expression)
/** A command that writes this text and a new line. No other program is needed. */
const say = (text: string) => ["find", ".", "-maxdepth", "0", "-printf", `${text}\\n`]

/** What can follow `%T`: every letter, find's own `@` and `+`, and signs that strftime expects a letter after. */
const TIME_FORMATS = Array.from("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ@+-_^#01:.%")
const inEveryFormat = (time: string) => TIME_FORMATS.map((format) => `<%${time}${format}>`).join("")
/** They move the time of every file, 03:04:05, to midnight, noon and the afternoon. */
const ZONES = ["XXX3", "XXX-9", "XXX-12"]

/** One name in each folder, so there is one order. */
const chain: Files = { "a/b/c/file.txt": "waffle\n" }
const links: Files = {
  "real/inside/leaf": "leaf",
  "to-real": { link: "real" },
  "to-leaf": { link: "real/inside/leaf" },
  broken: { link: "nowhere" },
  self: { link: "self" },
  "loop/again": { link: "." },
  "deep/up/again": { link: "../../deep" },
}
/** Following "self" fails with an error whose text is the C library's own, so only -P gets it. */
const linkNames = ["real", "to-real", "to-leaf", "broken", "loop/again"]

const names: Files = {
  "Upper.TXT": "",
  "lower.txt": "",
  ".hidden": "",
  "a b": "",
  "new\nline": "",
  "back\\slash": "",
  "star*": "",
  "[x]": "",
  "quote'": "",
  'double"': "",
  "-dash": "",
  "tab\there": "",
  café: "",
  日本: "",
}
const nameList = Object.keys(names).map((name) => `./${name}`)
const amongNames = among(...nameList)

const formattedTimes = find("a/b/c/file.txt", "-printf", inEveryFormat("T") + inEveryFormat("A"))

const sized = (bytes: number) => new Uint8Array(bytes)
const sizes: Files = {
  empty: "",
  one: "1",
  s511: sized(511),
  s512: sized(512),
  s513: sized(513),
  s1024: sized(1024),
  s1025: sized(1025),
  s1048576: sized(1_048_576),
  s1048577: sized(1_048_577),
}
const amongSizes = among(...Object.keys(sizes))

const modes = [
  0o000, 0o111, 0o200, 0o400, 0o444, 0o600, 0o644, 0o755, 0o777, 0o4755, 0o2755, 0o1644,
]
const rights: Files = Object.fromEntries(
  modes.map((mode) => [`m${mode.toString(8).padStart(4, "0")}`, { text: "x", mode }]),
)
const amongRights = among(...Object.keys(rights))

const REGEX_TYPES = [
  "findutils-default",
  "ed",
  "emacs",
  "gnu-awk",
  "grep",
  "posix-awk",
  "awk",
  "posix-basic",
  "posix-egrep",
  "egrep",
  "posix-extended",
  "posix-minimal-basic",
  "sed",
]

const wrongFinds: readonly Arguments[] = [
  ["-name"],
  ["-nosuch"],
  [".", "-size", "12q"],
  [".", "-size", ""],
  [".", "-type", "z"],
  [".", "-type", "ff"],
  [".", "-type", "f,"],
  [".", "-type", ""],
  [".", "-perm", "u+q"],
  [".", "-mtime", "x"],
  [".", "-maxdepth", "-1"],
  [".", "-maxdepth", "two"],
  [".", "(", "-true"],
  [".", "-true", ")"],
  [".", "(", ")"],
  [".", "!"],
  [".", "-o", "-true"],
  [".", "-true", "-o"],
  [".", "-true", "-a"],
  ["-true", "a"],
  [".", "-true", "a"],
  [".", "-newer", "missing"],
  [".", "-newerZt", "x"],
  [".", "-newermt", "no date"],
  [".", "-samefile", "missing"],
  [".", "-user", "nobody-here"],
  [".", "-group", "nobody-here"],
  [".", "-regextype", "none", "-regex", "x"],
  [".", "-regex", "\\("],
  [".", "-exec", "find"],
  [".", "-exec", "find", "{}", "{}", "+"],
  [".", "-exec", "+"],
  [".", "-exec", ";"],
  [".", "-exec"],
  [".", "-execdir", "{}", ";"],
  [".", "-printf"],
  [".", "-fprint"],
  [".", "-fprint", "missing/file"],
  [".", "-files0-from"],
  [".", "-files0-from", "missing"],
  ["-files0-from", "missing"],
  [".", "-inum", "x"],
  [".", "-links", "x"],
  [".", "-used", "nan"],
  [".", "-size", "99999999999999999999"],
  ["-E", "."],
  ["-O9", "a", "-type", "f"],
  ["-D", "nothing", ".", "-maxdepth", "0"],
  ["missing"],
  ["missing", "a", "also missing"],
  [""],
]

const wrongXargs: readonly Arguments[] = [
  ["-n", "0", "find"],
  ["-n", "x", "find"],
  ["-L", "0", "find"],
  ["-s", "0", "find"],
  ["-s", "x", "find"],
  ["-P", "-1", "find"],
  ["-P", "x", "find"],
  ["-d", "", "find"],
  ["-d", "ab", "find"],
  ["-d", "\\q", "find"],
  ["-d", "\\x100", "find"],
  ["-a", "missing", "find"],
  ["--nosuch"],
  ["-q"],
  ["-n"],
  ["--process-slot-var=A=B", "find"],
]

const walks: readonly LinuxCase[] = [
  {
    name: "a walk, and where it starts and ends",
    files: chain,
    run: [
      find(),
      find("."),
      find("a"),
      find("a/"),
      find("a//b/"),
      find("./a/.."),
      find("a", "a/b/c", "a"),
      find("a", "-maxdepth", "0"),
      find("a", "-maxdepth", "2"),
      find("a", "-mindepth", "2"),
      find("a", "-mindepth", "1", "-maxdepth", "1"),
      find("a", "-depth"),
      find("a", "-d"),
      find("a", "-name", "b", "-prune"),
      find("a", "-name", "b", "-prune", "-o", "-print"),
      find("a", "-depth", "-name", "b", "-prune", "-o", "-print"),
      find("a", "-name", "c", "-quit"),
      find("a", "-print", "-name", "b", "-quit"),
      find("a", "-xdev"),
      find("a", "-mount"),
      find("a", "-noleaf", "-ignore_readdir_race"),
      find("a", "-name", "b", "-maxdepth", "1"),
      find("a", "-nowarn", "-name", "b", "-maxdepth", "1"),
      find("a/b/c/file.txt/"),
      find("-O3", "a", "-type", "f"),
      find("--", "a"),
      find("a", "-follow", "-type", "d"),
    ],
  },
  {
    name: "operators",
    files: chain,
    run: [
      find("a", "!", "-type", "d"),
      find("a", "-not", "-name", "b"),
      find("a", "-type", "f", "-o", "-name", "b"),
      find("a", "-name", "a", "-or", "-name", "b", "-and", "-type", "f"),
      find("a", "(", "-name", "a", "-o", "-name", "b", ")", "-a", "-type", "d"),
      find("a", "-false", ",", "-name", "c"),
      find("a", "-true", "-false", "-o", "-print"),
      find("a", "-print", "-print"),
      find("a", "-type", "f", "-printf", "%f ", "-o", "-printf", "(%f) "),
      find("a", "-!", "-type", "d"),
    ],
  },
  {
    name: "wrong commands",
    files: { ...chain, "-dash": "" },
    run: wrongFinds.map((args) => find(...args)),
  },
  {
    name: "help",
    run: [find("--help"), find("-help"), xargs("", "--help"), xargs("", "--version")],
  },
  {
    name: "links",
    files: links,
    run: ["-P", "-H", "-L"].flatMap((how) => [
      find(how, ...linkNames, "-maxdepth", "0", "-printf", "%p %y %Y %l\\n"),
      find(how, "to-real"),
      find(how, "deep"),
      find(how, "real", "-lname", "*"),
      find(how, ...linkNames, "-maxdepth", "0", "-type", "l"),
      find(how, ...linkNames, "-maxdepth", "0", "-xtype", "l"),
      find(how, ...linkNames, "-maxdepth", "0", "-xtype", "d,f"),
      find(how, ...linkNames, "-maxdepth", "0", "-samefile", "real/inside/leaf"),
      find(how, ...linkNames, "-maxdepth", "0", "-samefile", "to-leaf"),
      find(how, ...linkNames, "-maxdepth", "0", "-ilname", "REAL*"),
    ]),
  },
]

const tests: readonly LinuxCase[] = [
  {
    name: "names",
    files: names,
    run: [
      amongNames("-name", "*"),
      amongNames("-name", "*.txt"),
      amongNames("-iname", "*.txt"),
      amongNames("-name", ".*"),
      amongNames("-name", "?hidden"),
      amongNames("-name", "[a-l]*"),
      amongNames("-name", "[!a-z]*"),
      amongNames("-name", "[[:upper:]]*"),
      amongNames("-name", "\\*"),
      amongNames("-name", "star\\*"),
      amongNames("-name", "[[]x]"),
      amongNames("-name", "["),
      amongNames("-name", "*\n*"),
      amongNames("-name", "back\\\\slash"),
      amongNames("-name", "./a b"),
      amongNames("-path", "./*b"),
      amongNames("-ipath", "./U*"),
      amongNames("-wholename", "*/-dash"),
      amongNames("-print0"),
      amongNames("-name", "caf?"),
      amongNames("-name", "caf??"),
      inUtf8(amongNames("-name", "caf?")),
      inUtf8(amongNames("-name", "??")),
      inUtf8(amongNames("-iname", "CAFÉ")),
      inUtf8(amongNames("-regex", "./..")),
    ],
  },
  {
    name: "regular expressions of each type",
    files: { ...names, aaa: "", "a+b": "", "a|b": "", "(a)": "", "a{2}": "", ab12: "" },
    run: REGEX_TYPES.flatMap((type) =>
      ["./a+", "./a\\+b", "./\\(a\\|b\\).*", "./(a|b).*", "./a{2}", "./.*[[:digit:]]", ".*txt"].map(
        (pattern) =>
          among(
            ...nameList,
            "aaa",
            "./aaa",
            "./a+b",
            "./a|b",
            "./(a)",
            "./a{2}",
            "./ab12",
          )("-regextype", type, "-regex", pattern),
      ),
    ),
  },
  {
    name: "sizes",
    files: { ...sizes, "folder/file": "" },
    run: [
      amongSizes("-printf", "%f %s\\n"),
      amongSizes("-empty"),
      ...["0", "1", "+1", "-2", "0c", "1c", "+512c", "-512c", "256w", "1k", "-1k", "1M", "2M"].map(
        (size) => amongSizes("-size", size),
      ),
      amongSizes("-size", "+0", "-size", "-2k"),
      among("folder", "folder/file")("-empty"),
    ],
  },
  {
    name: "times",
    files: chain,
    run: [
      ["-mtime", "+30"],
      ["-mtime", "-30"],
      ["-mmin", "+60"],
      ["-atime", "+30"],
      ["-amin", "-60"],
      ["-ctime", "-1"],
      ["-daystart", "-mtime", "+1"],
      ["-newermt", "2026-01-02 03:04:04"],
      ["-newermt", "2026-01-02 03:04:05"],
      ["-newermt", "@1767323044"],
      ["-newerat", "2026-01-02T00:00:00Z"],
      ["-newerct", "2026-01-02"],
      ["-newer", "a/b/c/file.txt"],
      ["-anewer", "a/b/c/file.txt"],
      ["-cnewer", "a/b/c/file.txt"],
      ["-newermt", "2026-01-02 03:04:05 +0100"],
      ["-printf", "%t|%a\\n"],
    ]
      .map((test) => find("a/b/c/file.txt", ...test))
      .concat(
        formattedTimes,
        ZONES.flatMap((TZ) => withEnv({ TZ }, formattedTimes)),
      ),
  },
  {
    name: "rights and owners",
    files: rights,
    run: [
      amongRights("-printf", "%f %m %#m %M %u %U %g %G %n\\n"),
      ...[
        "644",
        "-444",
        "/222",
        "-u=r",
        "/u=w,g=w",
        "u=rw,go=r",
        "+x",
        "/6000",
        "-4000",
        "0",
        "a+w",
      ].map((mode) => amongRights("-perm", mode)),
      amongRights("-readable"),
      amongRights("-writable"),
      amongRights("-executable"),
      amongRights("-user", "user", "-perm", "755"),
      amongRights("-user", "1000", "-perm", "755"),
      amongRights("-uid", "1000", "-gid", "1000", "-perm", "755"),
      amongRights("-group", "user", "-perm", "755"),
      amongRights("-uid", "+1000"),
      amongRights("-nouser", "-o", "-nogroup"),
      amongRights("-links", "1", "-perm", "755"),
    ],
  },
  {
    name: "what -printf writes",
    files: { ...chain, ...links, "sp ace/x": "12345" },
    run: [
      find("a", "-printf", "%p|%P|%f|%h|%H|%d|%y|%Y\\n"),
      find("./a/", "-printf", "%p|%P|%f|%h|%H|%d\\n"),
      find("a/b/c/file.txt", "-printf", "[%10s][%-10s][%010s][%5f][%.3f][%-12.4p]\\n"),
      find("a/b/c/file.txt", "-printf", "\\a\\b\\f\\n\\r\\t\\v\\\\\\101\\060\\0end"),
      find("a/b/c/file.txt", "-printf", "stops here\\cnot this"),
      find("a/b/c/file.txt", "-printf", "100%% %"),
      find("a/b/c/file.txt", "-printf", "%Q\\q"),
      find("a/b/c/file.txt", "-printf", "%T"),
      find("a/b/c/file.txt", "-printf", ""),
      find("sp ace", "-name", "x", "-printf", "%p %s\\n", "-print0"),
      find("broken", "self", "to-leaf", "-printf", "%p %y %Y %l\\n"),
      find("/", "-maxdepth", "0", "-printf", "%p|%f|%h|%P|%H\\n"),
    ],
  },
  {
    name: "output into files",
    files: chain,
    run: [
      find("a", "-fprint", "printed", "-fprint0", "printed0", "-fprintf", "formatted", "%f %d\\n"),
      find("a", "-fprint", "/dev/stdout"),
      find("a", "-fprint", "/dev/stderr"),
      find("a", "-name", "none", "-fprint", "nothing"),
      find("a", "-fprint", "twice", "-fprint", "twice"),
      find("a", "-print", "-fprint", "/dev/full"),
    ],
  },
  {
    name: "paths from a file",
    files: { ...chain, list: "a/b\0a\0", holes: "a\0\0missing\0a/b", "no-end": "a", nothing: "" },
    run: [
      find("-files0-from", "list"),
      find("-files0-from", "holes", "-maxdepth", "0"),
      find("-files0-from", "no-end", "-maxdepth", "0"),
      find("-files0-from", "nothing"),
      { ...find("-files0-from", "-", "-maxdepth", "0"), stdin: "a/b/c\0a\0" },
      { ...find("-files0-from", "-", "-ok", "find", "{}", ";"), stdin: "a\0" },
      find("a", "-files0-from", "list"),
    ],
  },
  {
    name: "deleting",
    files: { ...chain, ...links, "keep/this": "", "keep/that/x": "", "gone/deep/er/y": "" },
    run: [
      find("gone", "-delete"),
      find("keep", "-name", "x", "-delete", "-print"),
      find("keep", "-name", "keep", "-delete"),
      find("to-real", "broken", "self", "-delete"),
      find("real", "-type", "f", "-delete"),
      find("a", "-prune", "-delete"),
      find("a", "-depth", "-prune", "-delete"),
      find("missing", "-delete"),
    ],
  },
]

const commands: readonly LinuxCase[] = [
  {
    name: "find runs commands",
    files: { ...chain, plain: "not a program" },
    run: [
      find("a", "-exec", ...say("<{}>"), ";"),
      find("a", "-exec", ...say("{} and {}"), ";", "-print"),
      find("a", "-type", "f", "-exec", "find", "{}", "missing", ";", "-print"),
      find("a", "-exec", "find", "missing", ";", "-o", "-print"),
      find("a", "-depth", "-exec", "find", "{}", "+"),
      find("a", "-exec", "find", "-maxdepth", "0", "{}", "+"),
      find("a", "-exec", "find", "missing", "{}", "+", "-print"),
      find("a", "-execdir", ...say("%p {}"), ";"),
      find("a", "-type", "f", "-execdir", "find", "{}", "+"),
      find("a", "-type", "f", "-execdir", "find", ".", "+"),
      find("a", "-name", "c", "-exec", "no-such-program", "{}", ";"),
      find("a", "-exec", "no-such-program", "{}", "+"),
      find("a", "-name", "c", "-exec", "./plain", "{}", ";"),
      find("a", "-name", "c", "-exec", "/usr/bin/find", "{}", ";"),
      find("a", "-name", "file.txt", "-exec", "find", "{}", ";", "-exec", "find", "{}", ";"),
      find("a", "-exec", ...say("+ {} ;"), ";"),
      {
        ...find("a", "-maxdepth", "1", "-execdir", "find", "{}", ";"),
        env: { PATH: ".:/usr/bin" },
      },
      {
        ...find("a", "-maxdepth", "1", "-execdir", "find", "{}", ";"),
        env: { PATH: "bin:/usr/bin" },
      },
    ],
  },
  {
    name: "find asks first",
    files: chain,
    run: [
      { ...find("a", "-ok", ...say("yes {}"), ";"), stdin: "y\nn\nYes\n\n" },
      { ...find("a", "-ok", ...say("yes {}"), ";", "-o", "-print"), stdin: "no\ny" },
      { ...find("a", "-okdir", ...say("yes {}"), ";"), stdin: "y\ny\ny\ny\n" },
      { ...find("a", "-ok", ...say("yes {}"), ";"), stdin: "" },
      { ...find("a", "-ok", "xargs", "-0", ...say("in"), ";"), stdin: "y\nleft over\n" },
      { ...find("a", "-ok", "find", "{}", "+"), stdin: "y\n" },
    ],
  },
  {
    name: "xargs reads its input",
    files: {
      one: "",
      two: "",
      "a b": "",
      "new\nline": "",
      "q'q": "",
      items: "one two\n",
      empty: "",
    },
    run: [
      xargs("one two\n", "-t", "find"),
      xargs("one\ttwo  \n\n 'a b' \"q'q\"\n", "-t", "find"),
      xargs("a\\ b q\\'q\n", "-t", "find"),
      xargs("one 'two\n", "find"),
      xargs('one "two\n', "find"),
      xargs("one\0a b\0new\nline\0", "-0", "-t", "find"),
      xargs("one\0two", "-0", "-n1", "find"),
      xargs("one:a b:q'q", "-d", ":", "-t", "find"),
      xargs("one\na b\n", "-d", "\\n", "-t", "find"),
      xargs("oneXtwoX", "-d", "X", "-n1", "find"),
      xargs("oneAtwo", "-d", "\\x41", "-t", "find"),
      xargs("oneAtwo", "-d", "\\101", "-t", "find"),
      xargs("ignored\n", "-a", "items", "-t", "find"),
      xargs("", "-a", "empty", ...say("once")),
      xargs("", ...say("once")),
      xargs(" \n\t\n", ...say("once")),
      xargs("", "-r", ...say("never")),
      xargs(" \n", "--no-run-if-empty", ...say("never")),
      xargs("one\nEND\ntwo\n", "-E", "END", "-t", "find"),
      xargs("one\n_\ntwo\n", "-e_", "-t", "find"),
      xargs("one\n_\ntwo\n", "-t", "find"),
      xargs("one\nEND\ntwo\n", "-0", "-E", "END", "-t", "find"),
      xargs("one \0 two", "-t", "find"),
      xargs("'' one", "-t", "find"),
    ],
  },
  {
    name: "xargs divides its input",
    files: { one: "", two: "", three: "", four: "", five: "" },
    run: [
      ...[
        ["-n1"],
        ["-n2"],
        ["-n", "2"],
        ["--max-args=3"],
        ["-n5"],
        ["-n2", "-x"],
        ["-L1"],
        ["-L2"],
        ["-l"],
        ["-l2"],
        ["--max-lines=1"],
        ["-s", "20"],
        ["-s", "15", "-n5"],
        ["-s", "14", "-n5", "-x"],
        ["-s", "5"],
        ["-n2", "-L1"],
        ["-L1", "-n2"],
        ["-P1", "-n2"],
        ["-P4", "-n5"],
      ].map((options) => xargs("one two\nthree \nfour\n\nfive\n", ...options, "-t", "find")),
      xargs(`${"x".repeat(200)}\n`, "-s", "100", "find"),
    ],
  },
  {
    name: "xargs puts its input into the command",
    files: { one: "", "a b": "", "q'q": "" },
    run: [
      xargs("one\n", "-I{}", ...say("<{}>")),
      xargs("one\na b\n  lead\n", "-I", "{}", ...say("<{}> <{}>")),
      xargs("one\na b\n", "-IX", "-t", "find", "X", "-name", "X"),
      xargs("one\n", "-i", ...say("<{}>")),
      xargs("one\n", "-i%", "-t", "find", "%"),
      xargs("one\n", "--replace=R", "-t", "find", "R"),
      xargs("one\0a b", "-0", "-I{}", ...say("<{}>")),
      xargs("find\n", "-I{}", "{}", "one"),
      xargs("one\ntwo\n", "-I{}", "-n2", ...say("<{}>")),
      xargs("one\ntwo\n", "-n2", "-I{}", ...say("<{}>")),
      xargs("one\n", "-I{}", "-L2", "-t", "find", "{}"),
      xargs("one\n\nq\\'q\n", "-I{}", "-t", "find", "{}"),
      xargs("", "-I{}", ...say("<{}>")),
      xargs(`${"y".repeat(200)}\n`, "-s", "120", "-I{}", ...say("<{}>")),
      // In any order. Each writes its line at once, where messages on stderr could mix.
      xargs("a b c", "-d", " ", "-P3", "-I{}", ...say("one of three")),
    ],
  },
  {
    name: "what xargs answers when its command fails",
    files: { ...chain, plain: "not a program" },
    run: [
      xargs("a missing a\n", "-n1", "find"),
      xargs("missing\n", "find"),
      xargs("x\n", "no-such-program"),
      xargs("x y\n", "-n1", "no-such-program"),
      xargs("x\n", "./plain"),
      xargs("x\n", "./a"),
      xargs("x\n", "./missing/program"),
      xargs("x\n", ""),
      xargs("a\n", "-p", "find"),
      xargs("x y\n", "-n1", "xargs", "-n0"),
    ],
  },
  {
    name: "wrong xargs commands",
    run: wrongXargs.map((args) => xargs("x\n", ...args)),
  },
]

/** They need nothing but `find` and `xargs`. */
export const ownCases: readonly LinuxCase[] = walks.concat(tests, commands)

const FOLDERS = 40
const FILES = 50
/** 2,000 files with names from `names`, in 40 folders, of 0 to 39 bytes. */
const manyFiles: Files = Object.fromEntries(
  Array.from({ length: FOLDERS * FILES }, (_, index) => {
    const folder = index % FOLDERS
    return [
      `tree/d${folder}/sub ${folder % 7}/file ${index}.${index % 3 ? "txt" : "c"}`,
      "x".repeat(folder),
    ]
  }),
)

const bash = (script: string): LinuxCommand => ({ argv: ["bash", "-c", script] })
/** Waits for a file. Without it the case ends at the command's time limit. */
const WAIT = "wait_for() { until [ -e $1 ]; do sleep 0.01; done; }; export -f wait_for; "
/** Waits until a process is gone. */
const GONE = "gone() { while kill -0 $1 2>/dev/null; do sleep 0.01; done; echo gone; }; "

const manyNames: readonly LinuxCase[] = [
  {
    name: "a big tree",
    files: manyFiles,
    run: [
      bash("find tree | sort | sha256sum"),
      bash("find tree -type f | wc -l; find tree -type d | wc -l"),
      bash("find tree -name '*.c' | sort | sha256sum"),
      bash("find tree -type f -size +20c -printf '%s %p\\n' | sort | sha256sum"),
      bash("find tree -name '*9.txt' -print0 | sort -z | sha256sum"),
      bash("find tree -type f -print0 | xargs -0 cat | wc -c"),
      bash("find tree -type f -print0 | xargs -0 -n 100 cat | wc -c"),
      bash("find tree -type f -print0 | xargs -0 -n 100 -P 4 cat | wc -c"),
      bash("find tree -type f -exec cat {} + | wc -c"),
      bash("find tree -type f -name '*7.c' -exec cat {} \\; | wc -c"),
      bash("find tree -type f -name '*7.c' -execdir cat {} + | wc -c"),
      bash("find tree -name 'sub 3' -prune -o -type f -print | wc -l"),
      bash("find tree -maxdepth 1 -type d -exec bash -c 'echo $#' count {} +"),
      bash("find tree -type f -name '*1.txt' -delete; find tree -type f | wc -l"),
      bash("find tree -depth -delete; ls"),
    ],
  },
  {
    name: "pipes that close early",
    files: manyFiles,
    run: [
      bash(
        "find tree tree tree tree tree tree tree -depth | head -n 1 | wc -l; echo ${PIPESTATUS[*]}",
      ),
      bash("find tree tree tree tree tree tree tree | head -c 0; echo ${PIPESTATUS[*]}"),
      bash("seq 100000 | xargs -n 1000 | head -n 1 | cksum; echo ${PIPESTATUS[*]:1}"),
      bash("find tree -type f -print0 | xargs -0 -n 200 bash -c 'exit 1'; echo ${PIPESTATUS[1]}"),
      bash("find tree > /dev/full; echo $?; rm -r tree"),
    ],
  },
]

const together: readonly LinuxCase[] = [
  {
    name: "xargs with other programs",
    files: { ...chain, list: "3\n1\n2\n" },
    run: [
      bash("echo a b c | xargs"),
      bash("echo a b c | xargs -n 2"),
      bash("seq 5 | xargs -n 2 echo x"),
      bash("seq 3 | xargs -I{} echo {}-{} '{'"),
      bash("seq 3 | xargs -I{} bash -c 'echo $(({} * 2))'"),
      bash("seq 20000 | xargs | wc"),
      bash("seq 20000 | xargs -s 1000 | wc"),
      bash("seq 8 | xargs -P 4 -n 1 echo | sort"),
      bash("seq 8 | xargs -P 0 -n 1 echo | sort"),
      bash(
        "seq 4 | xargs -P 2 -n 1 --process-slot-var=SLOT bash -c 'echo $SLOT; sleep 0.5' | sort -u",
      ),
      bash("echo x | xargs bash -c 'exit 255'; echo $?"),
      bash("seq 3 | xargs -n 1 bash -c 'echo $0; exit 255'; echo $?"),
      bash("seq 3 | xargs -n 1 bash -c 'echo $0; exit $0'; echo $?"),
      bash("echo x | xargs bash -c 'exit 126'; echo $?"),
      bash("echo x | xargs bash -c 'kill -9 $$'; echo $?"),
      bash("seq 3 | xargs -n 1 bash -c 'echo $0; kill $$'; echo $?"),
      bash("echo in | xargs -a list cat; echo $?"),
      bash("echo in | xargs -a list -n 3 bash -c 'cat; echo $0 $@'"),
      bash("echo x | xargs cat - ; echo $?"),
      bash("echo A=1 | xargs env -i"),
      bash("export LONG=$(seq 5000 | tr -d '\\n'); echo x | xargs bash -c 'echo ${#LONG}'"),
      bash("xargs --max-procs=2 --max-args=1 --null echo < <(printf 'a\\0a\\0')"),
    ],
  },
  {
    name: "find with other programs",
    files: { ...chain, "a/b/other": "other\n" },
    run: [
      bash("find a -type f -exec cat {} \\; | sort"),
      bash("find a -type f -exec cat {} + | sort"),
      bash(
        "find a -name file.txt -execdir cat file.txt \\; -execdir bash -c 'echo ${PWD##*/}' \\;",
      ),
      bash("find a -name c -exec bash -c 'exit 3' \\; -print; echo $?"),
      bash("find a -name c -exec bash -c 'exit 3' {} +; echo $?"),
      bash("find a -name c -exec bash -c 'kill -9 $$' \\; ; echo $?"),
      bash("find a -name c -exec bash -c 'kill -9 $$' {} + ; echo $?"),
      bash("find a -name file.txt -exec cp {} copy \\; ; cat copy"),
      bash("find a -name file.txt -exec rm {} \\; -print; find a -name file.txt"),
      bash("find a -exec bash -c 'exit 1' \\; -o -print | sort"),
      bash(
        "find a -maxdepth 0 -ls | { read -r _ _ mode _ user group _; echo $mode $user $group; }",
      ),
    ],
  },
  {
    name: "files that only a shell makes",
    run: [
      bash("echo one > one; ln one two; find one two -links 2 -samefile one"),
      bash("find one two -printf '%n %p\\n'"),
      bash(
        "touch -d '2026-03-04 05:06:07' new; touch -d '2026-03-04 05:06:06' old; find new old -newer old",
      ),
      bash("find new old -newermt '2026-03-04 05:06:06.5'"),
      bash("touch -a -d '2020-01-01' old; find new old -anewer old -o -newerma old"),
      bash("umask 777; mkdir locked; find locked; echo $?; find locked/x; echo $?"),
      bash("find . -name locked -prune -o -name one -print"),
      bash("find locked -maxdepth 0 -printf '%m %M\\n' -empty; rmdir locked"),
      bash("umask 222; mkdir fixed; umask 22; find fixed -exec touch {}/new \\; ; rmdir fixed"),
      bash(
        "mkdir bad; cd bad; touch $'\\377\\376' $'caf\\351'; find . -type f | sort | od -An -tx1; find . -name '*' -type f -print0 | xargs -0 rm; cd ..; rmdir bad",
      ),
      bash("mkdir bad; touch $'bad/\\377' ; find bad -name '?' | od -An -c; find bad -delete"),
      bash(
        "mkdir -p deep; cd deep; for i in {1..200}; do mkdir -p folder-with-a-long-name; cd folder-with-a-long-name; done; cd /tmp/linux-cases; find deep | tail -n 1 | wc -c; find deep -depth -delete; ls",
      ),
      bash("find /dev/null -type c; find /dev/null -size 0 ; find / -maxdepth 0 -type d"),
      bash("find / -maxdepth 1 -samefile /tmp"),
      // Nothing can set the time of %C. In a new file it is the time of %T.
      bash(
        `: > now; changed=$(find now -printf '${inEveryFormat("C")}') && written=$(find now -printf '${inEveryFormat("T")}') && [[ $changed == "$written" ]] && echo same`,
      ),
      bash("touch here; find here -mmin -5 -mtime 0 -newermt '-1 hour' -cmin -5"),
    ],
  },
]

const SLEEPER = "bash -c 'echo $$ > child; exec sleep 100'"
const signals: readonly LinuxCase[] = [
  {
    name: "signals while commands run",
    run: [
      // SIGUSR1 gives one place more, which counts once a command ends. The second then waits for the third beside it.
      bash(`${WAIT}seq 3 > in; xargs -P 1 -n 1 bash -c ': > at$0; case $0 in 1) wait_for go;; 2) wait_for at3;; esac; echo $0' < in > out &
pid=$!; wait_for at1; kill -USR1 $pid; : > go; wait $pid; echo $?; sort out; rm at*`),
      // SIGUSR2 takes one place away. The third command must not start while the second runs.
      bash(`${WAIT}seq 3 > in; xargs -P 2 -n 1 bash -c ': > at$0; case $0 in 1) wait_for end1;; 2) wait_for end2;; esac; echo $0' < in > out &
pid=$!; wait_for at1; wait_for at2; kill -USR2 $pid; : > end1; sleep 0.3; ls at*; : > end2; wait $pid; echo $?; sort out; ls at*`),
      bash(`${WAIT}${GONE}rm -f *; find . -maxdepth 0 -exec ${SLEEPER} \\; &
pid=$!; wait_for child; sleep 0.1; kill -TERM $pid; { wait $pid; } 2>/dev/null; echo $?; kill $(cat child); gone $(cat child)`),
      bash(`${WAIT}${GONE}rm -f *; seq 1 > in; xargs -P 2 ${SLEEPER} < in &
pid=$!; wait_for child; sleep 0.1; kill -TERM $pid; { wait $pid; } 2>/dev/null; echo $?; kill $(cat child); gone $(cat child)`),
      // As from a terminal: the signal goes to the whole group, and nobody stays behind.
      bash(`${WAIT}${GONE}rm -f *; set -m; find . -maxdepth 0 -exec ${SLEEPER} \\; 2>/dev/null &
pid=$!; wait_for child; sleep 0.1; kill -INT -$pid; { wait $pid; } 2>/dev/null; echo $?; gone $(cat child)`),
      bash(`${WAIT}${GONE}rm -f *; set -m; seq 3 > in; xargs -P 3 -n 1 bash -c 'echo $$ > child$0; exec sleep 100' < in 2>/dev/null &
pid=$!; for i in 1 2 3; do wait_for child$i; done; sleep 0.1; kill -INT -$pid; { wait $pid; } 2>/dev/null; echo $?; for i in 1 2 3; do gone $(cat child$i); done`),
      bash(`${WAIT}${GONE}rm -f *; seq 3 > in; xargs -P 3 -n 1 bash -c 'echo $$ > child$0; exec sleep 100' < in &
pid=$!; for i in 1 2 3; do wait_for child$i; done; sleep 0.1; kill $(cat child2); gone $(cat child2); kill $(cat child1 child3); wait $pid; echo $?; gone $(cat child1); gone $(cat child3); rm -f *`),
    ],
  },
]

/** They run bash and coreutils too. */
export const shellCases: readonly LinuxCase[] = manyNames.concat(together, signals)

const BIN = `${CASE_FOLDER}/bin`
const ANSWER = 'echo "$0 got $#: $*"\n'
/** Only "marked" and "astray" say what runs them. */
const scripts: Files = {
  "bin/plain": { text: ANSWER, mode: EXECUTABLE },
  "bin/fails": { text: `${ANSWER}exit 3\n`, mode: EXECUTABLE },
  "bin/empty": { text: "", mode: EXECUTABLE },
  "bin/marked": { text: `#!/bin/sh\n${ANSWER}`, mode: EXECUTABLE },
  "bin/astray": { text: `#!/no/such/shell\n${ANSWER}`, mode: EXECUTABLE },
  "closed/plain": ANSWER,
  "to/one": "",
}
/** The first folder has a "plain" that may not run. */
const SCRIPT_PATH = [`${CASE_FOLDER}/closed`, BIN, CASE_ENVIRONMENT.PATH].join(":")
const startedBy = (action: string) => {
  const start = (command: string, ...end: Arguments) =>
    find("to/one", action, command, "{}", ...end)
  // "after" shows whether find took the command for a success.
  const AFTER = [";", "-printf", "after\\n"]
  return ["plain", "fails", "empty", "marked", "astray"]
    .map((name) => start(`${BIN}/${name}`, ...AFTER))
    .concat(
      withEnv(
        { PATH: SCRIPT_PATH },
        start("plain", "+"),
        start("fails", "+"),
        start("empty", ...AFTER),
      ),
    )
}

/** They run `/bin/sh` too. */
export const scriptCases: readonly LinuxCase[] = [
  {
    name: "scripts, with and without a line that names their shell",
    files: scripts,
    run: [
      xargs("one two\n", "-n1", `${BIN}/plain`, "first"),
      xargs("one two\n", `${BIN}/fails`),
      xargs("one two\n", `${BIN}/empty`),
      xargs("one two\n", `${BIN}/marked`),
      xargs("one two\n", `${BIN}/astray`),
    ].concat(
      withEnv(
        { PATH: SCRIPT_PATH },
        xargs("one two\n", "-I{}", "plain", "<{}>"),
        xargs("", "empty"),
      ),
      startedBy("-exec"),
      startedBy("-execdir"),
    ),
  },
]

/** What one recording holds, in this order. */
export const cases = ownCases.concat(shellCases, scriptCases)
