/** What CPython says about itself for every way to start it. A Linux with Python in /usr/local says the same. */
const HOME = "/home/guest"
const PREFIX = "/usr/local"
const LIBRARY = `${PREFIX}/lib/python3.15`
const WHERE = `${HOME}/where.py`
const VENV = `${HOME}/env`
const LINK = `${HOME}/bin/py`
const IMPORT = "import where"

export const locationSource = {
  path: WHERE,
  text: "import os, sys\nprint(sys.executable, sys.prefix, sys.base_prefix, sys.argv, os.path.dirname(os.__file__))\n",
} as const

interface LocationCase {
  readonly name: string
  readonly path: string
  readonly args: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly stdout: string
}

const says = (executable: string, argv: readonly string[], prefix = PREFIX): string =>
  `${executable} ${prefix} ${PREFIX} [${argv.map((arg) => `'${arg}'`).join(", ")}] ${LIBRARY}\n`
/** Starts another Python the way a shell does, with a name of the caller's choice. */
const starts = (command: string, cwd = HOME): readonly string[] => [
  "-c",
  `import subprocess; subprocess.run(["${command}", "-m", "where"], cwd="${cwd}", check=True)`,
]

export const locationCases: readonly LocationCase[] = [
  {
    name: "-c",
    path: "/usr/bin/python",
    args: ["-c", IMPORT, "a"],
    stdout: says("/usr/bin/python", ["-c", "a"]),
  },
  {
    name: "-m",
    path: "/bin/python3",
    args: ["-m", "where", "a"],
    stdout: says("/bin/python3", [WHERE, "a"]),
  },
  {
    name: "a script from another folder",
    path: "/usr/bin/python3",
    args: [WHERE],
    cwd: "/",
    stdout: says("/usr/bin/python3", [WHERE]),
  },
  {
    name: "a symbolic link",
    path: "/usr/bin/python3",
    args: ["-c", `import os; os.mkdir("${HOME}/bin"); os.symlink("/usr/bin/python3", "${LINK}")`],
    stdout: "",
  },
  {
    name: "through the symbolic link",
    path: LINK,
    args: ["-m", "where"],
    stdout: says(LINK, [WHERE]),
  },
  {
    name: "through the symbolic link from another folder",
    path: LINK,
    args: ["-m", "where"],
    cwd: "/",
    env: { PYTHONPATH: HOME },
    stdout: says(LINK, [WHERE]),
  },
  {
    name: "by a relative path",
    path: "/usr/bin/python",
    args: starts("./python3", "/usr/bin"),
    env: { PYTHONPATH: HOME },
    stdout: says("/usr/bin/python3", [WHERE]),
  },
  {
    name: "by a name in PATH",
    path: "/usr/bin/python",
    args: starts("py"),
    env: { PATH: `${HOME}/bin:/usr/bin` },
    stdout: says(LINK, [WHERE]),
  },
  {
    name: "a virtual environment",
    path: "/usr/bin/python3",
    args: ["-m", "venv", "--without-pip", VENV],
    stdout: "",
  },
  {
    name: "-m in the virtual environment",
    path: `${VENV}/bin/python`,
    args: ["-m", "where"],
    stdout: says(`${VENV}/bin/python`, [WHERE], VENV),
  },
  {
    name: "-c in the virtual environment from another folder",
    path: `${VENV}/bin/python3`,
    args: ["-c", IMPORT],
    cwd: "/",
    env: { PYTHONPATH: HOME },
    stdout: says(`${VENV}/bin/python3`, ["-c"], VENV),
  },
  {
    name: "a child of the virtual environment",
    path: `${VENV}/bin/python`,
    args: ["-c", 'import subprocess, sys; subprocess.run([sys.executable, "-m", "where"])'],
    stdout: says(`${VENV}/bin/python`, [WHERE], VENV),
  },
]
