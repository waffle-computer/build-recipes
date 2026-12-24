const SUBPROCESS_SCRIPT = String.raw`import asyncio, os, signal, subprocess, sys, time

PYTHON = "/usr/bin/python"
PIPE = subprocess.PIPE

def child(code, *args):
    return [PYTHON, "-c", code, *args]

def run():
    shout = child("import sys; print(sys.stdin.read().upper(), end=''); print('oops', file=sys.stderr); sys.exit(3)")
    done = subprocess.run(shout, input="hello\n", capture_output=True, text=True)
    print("run:", repr(done.stdout), repr(done.stderr), done.returncode)
    try:
        subprocess.run(shout, input=b"", check=True, capture_output=True)
    except subprocess.CalledProcessError as error:
        print("check:", error.returncode)

def places():
    os.makedirs("/tmp/work", exist_ok=True)
    where = child("import os; print(os.getcwd(), os.environ.get('COLOR'))")
    print("cwd:", subprocess.check_output(where, cwd="/tmp/work", env={"COLOR": "blue"}).decode().strip())
    print("parent:", os.getcwd() != "/tmp/work")
    os.symlink(PYTHON, "/tmp/work/program")
    print("relative:", subprocess.check_output(["./program", "-c", "print('found')"], cwd="/tmp/work").decode().strip())

def shell():
    # No shell belongs to this family. Python takes -c too, so it stands in for one.
    print("shell:", subprocess.check_output("print('a | b', 6 * 7)", shell=True, executable=PYTHON).decode().strip())
    try:
        answer = subprocess.run("exit 3", shell=True).returncode
    except FileNotFoundError as error:
        answer = error.filename
    # Another package can bring /bin/sh.
    print("default shell:", answer == (3 if os.path.exists("/bin/sh") else "/bin/sh"))

def refusals():
    for command, options in ((["/no/such/program"], {}), (["no-such-program"], {}), ([PYTHON], {"cwd": "/no/such/place"})):
        try:
            subprocess.run(command, **options)
        except FileNotFoundError as error:
            print("missing:", error)
    try:
        subprocess.run([PYTHON], cwd=PYTHON)
    except NotADirectoryError as error:
        print("refused:", error.filename)
    for options in ({"preexec_fn": print}, {"user": 1}, {"group": 1}, {"extra_groups": [1]}):
        try:
            subprocess.run([PYTHON, "-c", ""], **options)
        except ValueError as error:
            print("unsupported:", error)
    print("fork:", hasattr(os, "fork"))

def cwds():
    base = "/tmp/cwds"
    file, locked = base + "/file", base + "/locked"
    os.makedirs(base + "/folder", exist_ok=True)
    os.makedirs(locked, exist_ok=True)
    os.symlink(PYTHON, base + "/folder/program")
    open(file, "w").close()
    os.chdir(base)
    there, missing, search = child("print('ran')"), ["/no/program"], ["python", "-c", "print('ran')"]
    first, last = {"PATH": "/usr/bin:/nowhere"}, {"PATH": "/nowhere:/usr/bin"}
    def attempt(label, command, **options):
        try:
            print(f"{label}:", subprocess.check_output(command, **options).decode().strip())
        except OSError as error:
            print(f"{label}: {type(error).__name__} {error.filename!r}")
    attempt("file, program there", there, cwd=file)
    attempt("file, program missing", missing, cwd=file)
    attempt("file, last in PATH", search, cwd=file, env=last)
    attempt("file, first in PATH", search, cwd=file, env=first)
    attempt("file, not in PATH", ["no-such-program"], cwd=file)
    attempt("below a file, program missing", missing, cwd=file + "/x")
    attempt("missing, program missing", missing, cwd="/no/cwd")
    attempt("missing, first in PATH", search, cwd="/no/cwd", env=first)
    attempt("empty, program there", there, cwd="")
    os.chmod(locked, 0)
    attempt("locked, program there", there, cwd=locked)
    attempt("locked, program missing", missing, cwd=locked)
    attempt("locked, first in PATH", search, cwd=locked, env=first)
    os.chmod(locked, 0o755)
    attempt("relative", child("import os; print(os.getcwd())"), cwd="folder")
    attempt("empty PATH entry", ["program", "-c", "print('ran')"], cwd="folder", env={"PATH": ""})
    attempt("relative PATH entry", ["program", "-c", "print('ran')"], env={"PATH": "folder"})

def coroutines():
    async def start(create, *command):
        try:
            await create(*command)
        except NotImplementedError as error:
            print("asyncio:", error)
    asyncio.run(start(asyncio.create_subprocess_exec, *child("open('/tmp/ran', 'w')")))
    asyncio.run(start(asyncio.create_subprocess_shell, "echo > /tmp/ran"))
    try:
        print("started:", os.waitpid(-1, 0))
    except ChildProcessError:
        print("started:", os.path.exists("/tmp/ran"))

def is_open(number):
    try:
        os.fstat(number)
    except OSError:
        return False
    return True

def limit():
    null = os.open(os.devnull, os.O_RDWR)
    os.dup2(null, 50)
    os.dup2(null, 51)
    lowered = 'ulimit -n 20 && exec "$@"'
    subprocess.run(["/bin/sh", "-c", lowered, "sh", PYTHON, sys.argv[0], "limited"], close_fds=False, check=True)

def limited():
    """Runs with a limit of 20 and with 50 and 51 open."""
    look = [PYTHON, sys.argv[0], "opened"]
    def attempt(label, **options):
        print(label, end=" ", flush=True)
        subprocess.run(look, check=True, **options)
    print("limit:", os.sysconf("SC_OPEN_MAX"))
    attempt("close_fds:")
    attempt("inherit:", close_fds=False)
    attempt("pass 50:", pass_fds=[50])
    for free in (3, 2):
        while sum(not is_open(number) for number in range(20)) > free:
            os.dup(1)
        attempt(f"{free} free:")

def opened():
    print([is_open(50), is_open(51)])

def directory():
    try:
        subprocess.run(["/tmp"])
    except PermissionError as error:
        print("directory:", error.filename)

def timeout():
    begin = time.monotonic()
    try:
        subprocess.run(child("import time; time.sleep(600)"), timeout=1)
    except subprocess.TimeoutExpired as error:
        print("timeout:", error.timeout, time.monotonic() - begin < 60)

def ends():
    waiting = subprocess.Popen(child("import time; print('up', flush=True); time.sleep(600)"), stdout=PIPE)
    print("alive:", waiting.stdout.readline(), waiting.poll())
    waiting.terminate()
    print("signal:", waiting.wait() == -signal.SIGTERM)
    waiting.stdout.close()

def pipeline():
    first = subprocess.Popen(child("for n in range(3): print(n)"), stdout=PIPE)
    second = subprocess.Popen(child("import sys; print(sum(map(int, sys.stdin)))"), stdin=first.stdout, stdout=PIPE)
    first.stdout.close()
    print("pipeline:", second.communicate()[0], first.wait(), second.returncode)

def session():
    who = child("import os; print(os.getsid(0) == os.getpid(), os.getpgid(0) == os.getpid())")
    for options in ({}, {"start_new_session": True}, {"process_group": 0}):
        try:
            print("session:", options, subprocess.check_output(who, **options).decode().strip())
        except NotImplementedError as error:
            print("session:", options, error)

def descriptors():
    kept, other = os.pipe()
    os.set_inheritable(other, True)
    look = child("""import os, sys
def is_open(number):
    try: os.fstat(number)
    except OSError: return False
    return True
print([is_open(int(number)) for number in sys.argv[1:]])""", str(kept), str(other))
    print("pass_fds:", subprocess.check_output(look, pass_fds=[kept]).decode().strip())
    print("close_fds=False:", subprocess.check_output(look, close_fds=False).decode().strip())
    os.close(kept)
    os.close(other)
    # The child's error stream is this process's output, and the reverse.
    swap = child("import sys; print('out'); print('err', file=sys.stderr)")
    saved = os.dup(2)
    kept, other = os.pipe()
    os.dup2(other, 2)
    os.close(other)
    subprocess.run(swap, stdout=2, stderr=1, check=True)
    os.dup2(saved, 2)
    os.close(saved)
    print("swapped:", os.read(kept, 99))
    os.close(kept)

def umask():
    before = os.umask(0o22)
    mask = child("import os; print(oct(os.umask(0)))")
    print("umask:", subprocess.check_output(mask, umask=0o27).decode().strip(), subprocess.check_output(mask).decode().strip())
    print("parent:", oct(os.umask(before)))

{"run": run, "places": places, "shell": shell, "refusals": refusals, "cwds": cwds, "coroutines": coroutines,
 "limit": limit, "limited": limited, "opened": opened, "directory": directory, "timeout": timeout, "ends": ends, "pipeline": pipeline,
 "session": session, "descriptors": descriptors, "umask": umask}[sys.argv[1]]()
`

const NO_OWNER = "user, group and extra_groups are not supported on WASI platforms"
const NO_SESSION =
  "start_new_session and process_group are not supported by this C library's posix_spawn()"

const NO_WAITING =
  "asyncio needs pidfd_open() or threads to wait for a subprocess, and Python on WASI has neither"

export interface SubprocessMode {
  readonly mode: string
  readonly stdout: readonly string[]
}

/** Starting programs from Python. Every child is another Python, so the cases need no other program. */
export const subprocessCases: {
  readonly script: string
  readonly modes: readonly SubprocessMode[]
  readonly shellModes: readonly SubprocessMode[]
  readonly nodeModes: readonly SubprocessMode[]
} = {
  script: SUBPROCESS_SCRIPT,
  modes: [
    { mode: "run", stdout: ["run: 'HELLO\\n' 'oops\\n' 3", "check: 3"] },
    { mode: "places", stdout: ["cwd: /tmp/work blue", "parent: True", "relative: found"] },
    { mode: "shell", stdout: ["shell: a | b 42", "default shell: True"] },
    {
      mode: "refusals",
      stdout: [
        "missing: [Errno 44] No such file or directory: '/no/such/program'",
        "missing: [Errno 44] No such file or directory: 'no-such-program'",
        "missing: [Errno 44] No such file or directory: '/no/such/place'",
        "refused: /usr/bin/python",
        "unsupported: preexec_fn is not supported on WASI platforms",
        `unsupported: ${NO_OWNER}`,
        `unsupported: ${NO_OWNER}`,
        `unsupported: ${NO_OWNER}`,
        "fork: False",
      ],
    },
    {
      // What Linux answers, too.
      mode: "cwds",
      stdout: [
        "file, program there: NotADirectoryError '/tmp/cwds/file'",
        "file, program missing: NotADirectoryError '/tmp/cwds/file'",
        "file, last in PATH: NotADirectoryError '/tmp/cwds/file'",
        "file, first in PATH: NotADirectoryError '/tmp/cwds/file'",
        "file, not in PATH: NotADirectoryError '/tmp/cwds/file'",
        "below a file, program missing: NotADirectoryError '/tmp/cwds/file/x'",
        "missing, program missing: FileNotFoundError '/no/cwd'",
        "missing, first in PATH: FileNotFoundError '/no/cwd'",
        "empty, program there: FileNotFoundError ''",
        "locked, program there: PermissionError '/tmp/cwds/locked'",
        "locked, program missing: PermissionError '/tmp/cwds/locked'",
        "locked, first in PATH: PermissionError '/tmp/cwds/locked'",
        "relative: /tmp/cwds/folder",
        "empty PATH entry: ran",
        "relative PATH entry: ran",
      ],
    },
    {
      mode: "coroutines",
      stdout: [`asyncio: ${NO_WAITING}`, `asyncio: ${NO_WAITING}`, "started: False"],
    },
    { mode: "timeout", stdout: ["timeout: 1 True"] },
    { mode: "ends", stdout: ["alive: b'up\\n' None", "signal: True"] },
    { mode: "pipeline", stdout: ["pipeline: b'3\\n' 0 0"] },
    {
      // Waffle's C library 0.4.34 refuses both flags of posix_spawn. With one that passes them on, a new session
      // prints "True True" and a new process group "False True".
      mode: "session",
      stdout: [
        "session: {} False False",
        `session: {'start_new_session': True} ${NO_SESSION}`,
        `session: {'process_group': 0} ${NO_SESSION}`,
      ],
    },
    {
      mode: "descriptors",
      stdout: [
        "err",
        "pass_fds: [True, False]",
        "close_fds=False: [False, True]",
        "swapped: b'out\\n'",
      ],
    },
    { mode: "umask", stdout: ["umask: 0o27 0o22", "parent: 0o22"] },
  ],
  /** These lower the limit on descriptors, which takes the `ulimit` of a shell at `/bin/sh`. */
  shellModes: [
    {
      mode: "limit",
      stdout: [
        "limit: 20",
        "close_fds: [False, False]",
        "inherit: [True, True]",
        "pass 50: [True, False]",
        "3 free: [False, False]",
        "2 free: [False, False]",
      ],
    },
  ],
  /** Waffle 0.0.212 also writes this refusal to the page's console, which the browser checks require to be empty. */
  nodeModes: [{ mode: "directory", stdout: ["directory: /tmp"] }],
}
