import { PRUNED_STDLIB_SUBTREES } from "../src/stdlib-tar.ts"
import { asyncioCase } from "./asyncio-case.ts"
import { sqlitePatternsCase } from "./sqlite-case.ts"

export const cases = [
  {
    script: "script with spaces.py",
    args: ["", "two words", "β", "--flag"],
    status: 0,
    stdout: '["script with spaces.py", "", "two words", "β", "--flag"]\n',
    stderr: "",
    pwd: "absent",
  },
  {
    script: "stdlib.py",
    args: [],
    status: 0,
    stdout: '{"answer": 42, "square": 49}\nstdlib file written\n',
    stderr: "",
    pwd: "stale",
  },
  { script: "exit.py", args: [], status: 7, stdout: "out\n", stderr: "err\n", pwd: "absent" },
  {
    script: "cwd.py",
    args: [],
    status: 0,
    stdout: "/home/guest\nNone\n",
    stderr: "",
    pwd: "absent",
  },
  {
    script: "cwd.py",
    args: [],
    status: 0,
    stdout: "/home/guest\n/stale-directory\n",
    stderr: "",
    pwd: "stale",
  },
] as const

export const sources: Record<string, string> = {
  "script with spaces.py":
    "import json, sys\nprint(json.dumps([sys.argv[0].rsplit('/', 1)[-1], *sys.argv[1:]], ensure_ascii=False))\n",
  "stdlib.py":
    "import json, math\nfrom pathlib import Path\nPath('created.json').write_text(json.dumps({'answer': 42, 'square': math.isqrt(2401)}))\nprint(Path('created.json').read_text())\nprint('stdlib file written')\n",
  "exit.py": "import sys\nprint('out')\nprint('err', file=sys.stderr)\nsys.exit(7)\n",
  "cwd.py": "import os\nprint(os.getcwd())\nprint(os.environ.get('PWD'))\n",
}

export type PublicUsageCase =
  | {
      readonly name: string
      readonly kind: "script"
      readonly script: string
      readonly input?: string
      readonly cwd?: string
      readonly files?: Record<string, string>
      readonly status: number
      readonly stdout: string
      readonly stderr?: string
      readonly stderrIncludes?: never
    }
  | {
      readonly name: string
      readonly kind: "command" | "module"
      readonly args: readonly string[]
      readonly input?: string
      readonly cwd?: string
      readonly files?: Record<string, string>
      readonly status: number
      readonly stdout: string
      readonly stderr?: string
      readonly stderrIncludes?: string
    }

export const loadAverageCase = {
  name: "os.getloadavg reports three finite, nonnegative loads",
  kind: "command",
  args: [
    "-c",
    `import math, os
try:
    loads = os.getloadavg()
except OSError as error:
    print(error)
else:
    print(len(loads) == 3 and all(isinstance(n, float) and math.isfinite(n) and n >= 0 for n in loads))`,
  ],
  status: 0,
  stdout: "True\n",
} as const

const DISABLED_C_TEST_MODULES = [
  "_testbuffer",
  "_testcapi",
  "_testclinic",
  "_testclinic_limited",
  "_testinternalcapi",
  "_testlimitedcapi",
  "_xxtestfuzz",
  "xxsubtype",
] as const

export const selectedStdlibProbeCase = {
  name: "selected stdlib, zoneinfo, ensurepip, and disabled C test modules match contract",
  kind: "command",
  args: [
    "-c",
    `import ensurepip, importlib.util, sys, sysconfig, zoneinfo
pruned = ${JSON.stringify(PRUNED_STDLIB_SUBTREES)}
c_tests = ${JSON.stringify(DISABLED_C_TEST_MODULES)}
print(
    zoneinfo.ZoneInfo.__name__,
    "/usr/share/zoneinfo" in zoneinfo.TZPATH,
    ensurepip.version(),
    sysconfig.get_config_var("TEST_MODULES"),
    [m for m in pruned if importlib.util.find_spec(m) is not None],
    [m for m in c_tests if m in sys.builtin_module_names],
)`,
  ],
  status: 0,
  stdout: "ZoneInfo True 26.2.2 no [] []\n",
  stderr: "",
} as const

/** The calls that CPython's own WASI settings leave out, and `scripts/config.site-waffle` allows. */
export const libcCallsCase = {
  name: "os has the calls that stock WASI lacks",
  kind: "script",
  script: "libc-calls.py",
  status: 0,
  stdout: [
    "pipe: b'through'",
    "eventfd: 3",
    "vectors: 6 [b'abc', b'def'] 6 [b'UVW', b'XYZ']",
    "fifo: True b'queued'",
    "node: True (1, 3) Operation not permitted",
    "copied modes: 0o750 0o750",
    "modes: 0o600 0o640 0o604",
    "listed by descriptor: ['fifo', 'plain', 'tool', 'tool copy', 'vectors']",
    "blocks: True True",
    "made by descriptor: True True 0o604 0o640",
    "removed: False False",
    "",
  ].join("\n"),
  stderr: "",
} as const

export const publicUsageCases: readonly PublicUsageCase[] = [
  loadAverageCase,
  libcCallsCase,
  {
    name: "asyncio serves TCP and Unix clients and reads a pipe",
    kind: "script",
    script: "async-servers.py",
    status: 0,
    stdout: asyncioCase.stdout,
  },
  {
    name: sqlitePatternsCase.name,
    kind: "script",
    script: "sqlite-patterns.py",
    status: 0,
    stdout: sqlitePatternsCase.stdout,
  },
  {
    name: "piped script source runs through EOF without a final newline",
    kind: "command",
    args: ["-"],
    input: "import sys\nprint('source ✓', sys.argv[0])",
    status: 0,
    stdout: "source ✓ -\n",
    stderr: "",
  },
  {
    name: "stdin reads UTF-8 and reaches EOF",
    kind: "script",
    script: "stdin-utf8.py",
    input: "héllo\n終",
    status: 0,
    stdout: '{"text": "héllo\\n終", "bytes": 10, "eof": true}\n',
    stderr: "",
  },
  {
    name: "-c preserves empty, spaced and Unicode arguments",
    kind: "command",
    args: [
      "-c",
      "import json, sys; print(json.dumps(sys.argv, ensure_ascii=False))",
      "",
      "two words",
      "β",
    ],
    status: 0,
    stdout: '["-c", "", "two words", "β"]\n',
    stderr: "",
  },
  {
    name: "json.tool compact valid stdin",
    kind: "module",
    args: ["-m", "json.tool", "--compact"],
    input: '{"b":2,"a":"é"}\n',
    status: 0,
    stdout: '{"b":2,"a":"\\u00e9"}\n',
    stderr: "",
  },
  {
    name: "json.tool compact invalid stdin",
    kind: "module",
    args: ["-m", "json.tool", "--compact"],
    input: '{"b":\n',
    status: 1,
    stdout: "",
    stderrIncludes: "Expecting value",
  },
  {
    name: "relative Unicode and spaced filename follows cwd",
    kind: "command",
    args: ["-c", "from pathlib import Path; print(Path('name with spaces.txt').read_text())"],
    cwd: "/home/guest/資料 cwd",
    files: { "name with spaces.txt": "relative UTF-8 ✓\n" },
    status: 0,
    stdout: "relative UTF-8 ✓\n\n",
    stderr: "",
  },
  {
    name: "UTF-8 stdout, stderr, and exit status are normalized",
    kind: "command",
    args: ["-c", "import sys; print('out é'); print('err 終', file=sys.stderr); sys.exit(7)"],
    status: 7,
    stdout: "out é\n",
    stderr: "err 終\n",
  },
  {
    name: "json.tool usage error is stable",
    kind: "module",
    args: ["-m", "json.tool", "--definitely-invalid"],
    status: 2,
    stdout: "",
    stderrIncludes: "usage:",
  },
  {
    name: "script path with Unicode and spaces remains relative",
    kind: "script",
    script: "資料 dir/script with spaces.py",
    cwd: "/home/guest/資料 cwd",
    files: { "input file.txt": "payload\n" },
    status: 0,
    stdout: "payload\n",
    stderr: "",
  },
  {
    name: "unittest discovers and runs a guest test module",
    kind: "module",
    args: ["-m", "unittest", "discover", "-s", ".", "-p", "test_*.py"],
    cwd: "/home/guest/unittest_suite",
    files: {
      "test_math_ops.py":
        "import unittest\n\nclass MathOpsTest(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(2 + 2, 4)\n",
    },
    status: 0,
    stdout: "",
    stderrIncludes: "Ran 1 test",
  },
  selectedStdlibProbeCase,
  {
    name: "ensurepip version and venv --without-pip remain available",
    kind: "command",
    args: [
      "-c",
      "import ensurepip, pathlib, tempfile, venv\nwith tempfile.TemporaryDirectory() as root:\n    venv.create(root, symlinks=True, with_pip=False)\n    print(ensurepip.version(), (pathlib.Path(root) / 'pyvenv.cfg').is_file())",
    ],
    status: 0,
    stdout: "26.2.2 True\n",
    stderr: "",
  },
]

const LIBC_CALLS_SCRIPT = String.raw`import os, shutil, stat, tempfile

root = tempfile.mkdtemp()
os.chdir(root)

readable, writable = os.pipe()
os.write(writable, b"through")
print("pipe:", os.read(readable, 64))

counter = os.eventfd(1)
os.eventfd_write(counter, 2)
print("eventfd:", os.eventfd_read(counter))

with open("vectors", "wb+") as file:
    descriptor = file.fileno()
    parts = [bytearray(3), bytearray(3)]
    wrote = os.writev(descriptor, [b"abc", b"def"])
    os.lseek(descriptor, 0, os.SEEK_SET)
    os.readv(descriptor, parts)
    placed = os.pwritev(descriptor, [b"UVW", b"XYZ"], 0)
    again = [bytearray(3), bytearray(3)]
    os.preadv(descriptor, again, 0)
    print("vectors:", wrote, [bytes(part) for part in parts], placed, [bytes(part) for part in again])

os.mkfifo("fifo", 0o600)
fifo = os.open("fifo", os.O_RDWR | os.O_NONBLOCK)
os.write(fifo, b"queued")
print("fifo:", stat.S_ISFIFO(os.stat("fifo").st_mode), os.read(fifo, 64))

os.mknod("plain", 0o600)
null = os.makedev(1, 3)
try:
    os.mknod("null", 0o600 | stat.S_IFCHR, null)
except PermissionError as error:
    print("node:", stat.S_ISREG(os.stat("plain").st_mode), (os.major(null), os.minor(null)), error.strerror)

mode = lambda path: oct(stat.S_IMODE(os.stat(path).st_mode))
open("tool", "w").close()
os.chmod("tool", 0o750)
shutil.copy("tool", "tool copy")
shutil.copymode("tool", "plain")
print("copied modes:", mode("tool copy"), mode("plain"))

directory = os.open(".", os.O_RDONLY)
with open("tool", "w") as file:
    os.chmod("tool", 0o600)
    modes = [mode("tool")]
    os.fchmod(file.fileno(), 0o640)
    modes.append(mode("tool"))
    os.chmod("tool", 0o604, dir_fd=directory)
    modes.append(mode("tool"))
print("modes:", *modes)

print("listed by descriptor:", sorted(os.listdir(directory)))
print("blocks:", os.statvfs(".").f_bsize > 0, os.fstatvfs(directory).f_bsize > 0)

os.chdir("/")
os.mkfifo("fifo at", 0o604, dir_fd=directory)
os.mknod("node at", 0o640, dir_fd=directory)
made = [os.stat(f"{root}/{name}") for name in ("fifo at", "node at")]
print("made by descriptor:", stat.S_ISFIFO(made[0].st_mode), stat.S_ISREG(made[1].st_mode), *(oct(stat.S_IMODE(item.st_mode)) for item in made))
os.close(directory)

with tempfile.TemporaryDirectory() as folder:
    os.makedirs(f"{folder}/deep/tree")
    os.chmod(f"{folder}/deep", 0o500)
os.makedirs(f"{root}/deep/tree")
shutil.rmtree(root)
print("removed:", os.path.exists(folder), os.path.exists(root))
`

export const publicUsageSources: Record<string, string> = {
  "libc-calls.py": LIBC_CALLS_SCRIPT,
  "async-servers.py": asyncioCase.script,
  "sqlite-patterns.py": sqlitePatternsCase.script,
  "stdin-utf8.py":
    "import json, sys\ntext = sys.stdin.read()\nprint(json.dumps({'text': text, 'bytes': len(text.encode()), 'eof': sys.stdin.read() == ''}, ensure_ascii=False))\n",
  "資料 dir/script with spaces.py":
    "from pathlib import Path\nprint(Path('input file.txt').read_text(), end='')\n",
}
