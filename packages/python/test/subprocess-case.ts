const SUBPROCESS_SCRIPT = String.raw`import os, signal, subprocess, sys, time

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
        subprocess.run("exit", shell=True)
    except FileNotFoundError as error:
        print("no shell:", error.filename)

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

{"run": run, "places": places, "shell": shell, "refusals": refusals, "directory": directory, "timeout": timeout, "ends": ends, "pipeline": pipeline,
 "session": session, "descriptors": descriptors, "umask": umask}[sys.argv[1]]()
`

const NO_OWNER = "user, group and extra_groups are not supported on WASI platforms"
const NO_SESSION =
  "start_new_session and process_group are not supported by this C library's posix_spawn()"

interface SubprocessMode {
  readonly mode: string
  readonly stdout: readonly string[]
}

/** Starting programs from Python. Every child is another Python, so the cases need no other program. */
export const subprocessCases: {
  readonly script: string
  readonly modes: readonly SubprocessMode[]
  readonly nodeModes: readonly SubprocessMode[]
} = {
  script: SUBPROCESS_SCRIPT,
  modes: [
    { mode: "run", stdout: ["run: 'HELLO\\n' 'oops\\n' 3", "check: 3"] },
    { mode: "places", stdout: ["cwd: /tmp/work blue", "parent: True", "relative: found"] },
    { mode: "shell", stdout: ["shell: a | b 42", "no shell: /bin/sh"] },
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
  /** Waffle 0.0.212 also writes this refusal to the page's console, which the browser checks require to be empty. */
  nodeModes: [{ mode: "directory", stdout: ["directory: /tmp"] }],
}
