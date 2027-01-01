import { diffutilsAcceptanceCases } from "../packages/diffutils/tests/acceptance.ts"
import { gitThreadCases } from "./threads/git-acceptance.ts"
import { initHostctlAcceptanceCases } from "./browser/init-hostctl-acceptance.ts"
import { initShutdownAcceptanceCases } from "./browser/init-shutdown-acceptance.ts"
import { awkProcessCases } from "../packages/awk/tests/acceptance.ts"
import { grepAcceptanceCases } from "../packages/grep/tests/acceptance.ts"
import { gzipAcceptanceCases } from "../packages/gzip/tests/acceptance.ts"
import { lessAcceptanceCases } from "../packages/less/tests/acceptance.ts"
import { libarchiveCases } from "../packages/libarchive/tests/acceptance.ts"
import { patchAcceptanceCases } from "../packages/patch/tests/acceptance.ts"
import { sedAcceptanceCases } from "../packages/sed/tests/acceptance.ts"
import { asyncioCase } from "../packages/python/test/asyncio-case.ts"
import { sqlitePatternsCase } from "../packages/python/test/sqlite-case.ts"
import { sqlite3AcceptanceCases } from "../packages/sqlite3/tests/acceptance.ts"
import { treeAcceptanceCases } from "../packages/tree/tests/acceptance.ts"
import { yqAcceptanceCases } from "../packages/yq/tests/acceptance.ts"
import { subprocessCases, type SubprocessMode } from "../packages/python/test/subprocess-case.ts"
import { xanAcceptanceCases } from "../packages/xan/tests/acceptance.ts"
import { assertKnownNetworkGap, KNOWN_NETWORK_GAP } from "./network-fixtures/known-gap.ts"
import { binutilsAcceptanceCases } from "./browser/binutils-acceptance.ts"
import { coreutilsAcceptanceCases } from "./browser/coreutils-acceptance.ts"
import { fileAcceptanceCases } from "./browser/file-acceptance.ts"
import { shellAcceptanceCases } from "./browser/shell-acceptance.ts"
import {
  assert,
  commandRequest,
  expectBytes,
  expectExecution,
  expectExit,
  stdinCommandRequest,
  type Execution,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
  type PythonBrowserNetworkContext,
} from "./acceptance/session.ts"
import { utilLinuxAcceptanceCases } from "./browser/util-linux-acceptance.ts"
import { BTOP_PROGRAM_ID, FAMILY, PYTHON_CONTRACT, type KnownFamily } from "./release-schema.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

async function runAwkAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-awk")
  await session.filesystem.writeFile("/accept-awk/data.txt", "alpha 10\nbeta 32\n")
  const sum = commandRequest(["awk", "{ sum += $2 } END { print sum }", "data.txt"], "/accept-awk")
  expectExecution(await session.exec(sum), 0, "42\n")

  const bad = commandRequest(["awk", "{ print $1 }", "missing.txt"], "/accept-awk")
  const badResult = await session.exec(bad)
  expectExit(badResult.exit, 2)
  assert(decoder.decode(badResult.stderr).length > 0, "awk missing file should write stderr")
}

async function runBtopAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  const configOption = "--config"
  const help = commandRequest([BTOP_PROGRAM_ID, "--help"])
  assert(await session.filesystem.lookup(help.executable), "Missing installed btop command")
  const usage = await session.exec(help)
  expectCommandExit(usage, help.argv, 0)
  expectBytes(usage.stderr, "", "btop help stderr")
  const text = decoder.decode(usage.stdout)
  assert(text.includes(BTOP_PROGRAM_ID) && text.includes(configOption), "Missing btop config help")

  const missing = commandRequest([BTOP_PROGRAM_ID, configOption])
  const error = await session.exec(missing)
  expectCommandExit(error, missing.argv, 1)
  expectBytes(error.stderr, "", "btop config stderr")
  assert(
    decoder.decode(error.stdout).includes("Config requires an argument"),
    "Missing btop config argument diagnostic",
  )
}

async function runFastfetchAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/etc")
  await session.filesystem.writeFile("/etc/os-release", 'NAME="Test guest"\nID=test\n')
  const request = commandRequest([FAMILY.FASTFETCH])
  const result = await session.exec(request)
  expectCommandExit(result, request.argv, 0)
  expectBytes(result.stderr, "", "fastfetch stderr")
  const output = decoder.decode(result.stdout)
  assert(output.includes("▀") && output.includes("▄"), "Missing half-block waffle")
  assert(output.includes("OS    Test guest"), "Missing guest OS name")
  assert(output.includes("Arch  wasm32"), "Missing guest architecture")
}

async function runDiffutilsAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-diff")
  await session.filesystem.writeFile("/accept-diff/a.txt", "one\ntwo\n")
  await session.filesystem.writeFile("/accept-diff/b.txt", "one\nthree\n")

  const diff = commandRequest(["diff", "-u", "a.txt", "b.txt"], "/accept-diff")
  const diffRes = await session.exec(diff)
  expectExit(diffRes.exit, 1)
  const diffText = decoder.decode(diffRes.stdout)
  assert(diffText.includes("-two\n+three\n"), `Unexpected diff output: ${diffText}`)

  const cmpEqual = commandRequest(["cmp", "-s", "a.txt", "a.txt"], "/accept-diff")
  expectExecution(await session.exec(cmpEqual), 0, "")

  const cmpDiff = commandRequest(["cmp", "-s", "a.txt", "b.txt"], "/accept-diff")
  expectExecution(await session.exec(cmpDiff), 1, "")
}

async function runGrepAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  const match = stdinCommandRequest(["grep", "-i", "waffle"], "hello\nWaffle OS\nbye\n")
  expectExecution(await session.exec(match), 0, "Waffle OS\n")

  const noMatch = stdinCommandRequest(["grep", "absent"], "hello\nworld\n")
  expectExecution(await session.exec(noMatch), 1, "")
}

async function runJqAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  const filter = stdinCommandRequest(["jq", "-c", "[.items[] | . + 1]"], '{"items":[1,2,3]}', "/", {
    NO_COLOR: "1",
  })
  expectExecution(await session.exec(filter), 0, "[2,3,4]\n")

  const syntaxErr = stdinCommandRequest(["jq", "[unclosed"], "{}", "/", { NO_COLOR: "1" })
  const syntaxRes = await session.exec(syntaxErr)
  assert(
    syntaxRes.exit.kind === "exited" && syntaxRes.exit.code !== 0,
    "jq syntax error should exit non-zero",
  )
}

async function runTarAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-tar/src/sub")
  await session.filesystem.mkdirp("/accept-tar/out")
  await session.filesystem.writeFile("/accept-tar/src/hello.txt", "hello-tar\n")
  await session.filesystem.writeFile("/accept-tar/src/sub/nested.txt", "nested-tar\n")

  const create = commandRequest(
    ["tar", "-czf", "/accept-tar/bundle.tar.gz", "-C", "/accept-tar/src", "hello.txt", "sub"],
    "/accept-tar",
  )
  expectExecution(await session.exec(create), 0, "")

  const extract = commandRequest(
    ["tar", "-xzf", "/accept-tar/bundle.tar.gz", "-C", "/accept-tar/out"],
    "/accept-tar",
  )
  expectExecution(await session.exec(extract), 0, "")

  const hello = decoder.decode(await session.filesystem.readFile("/accept-tar/out/hello.txt"))
  const nested = decoder.decode(await session.filesystem.readFile("/accept-tar/out/sub/nested.txt"))
  assert(hello === "hello-tar\n", `Unexpected tar hello.txt: ${JSON.stringify(hello)}`)
  assert(nested === "nested-tar\n", `Unexpected tar nested.txt: ${JSON.stringify(nested)}`)
}

function expectCommandExit(result: Execution, argv: readonly string[], expectedCode: number): void {
  assert(
    result.exit.kind === "exited" && result.exit.code === expectedCode,
    `Unexpected exit for ${JSON.stringify(argv)}: ${JSON.stringify(result.exit)}; ` +
      `stdout=${JSON.stringify(decoder.decode(result.stdout))}; ` +
      `stderr=${JSON.stringify(decoder.decode(result.stderr))}`,
  )
}

async function runGitWasiAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-git")
  const gitEnv = {
    HOME: "/accept-git",
    GIT_EXEC_PATH: "/usr/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "maintenance.auto",
    GIT_CONFIG_VALUE_0: "false",
    GIT_AUTHOR_NAME: "Waffle CI",
    GIT_AUTHOR_EMAIL: "ci@waffleos.dev",
    GIT_AUTHOR_DATE: "1700000000 +0000",
    GIT_COMMITTER_NAME: "Waffle CI",
    GIT_COMMITTER_EMAIL: "ci@waffleos.dev",
    GIT_COMMITTER_DATE: "1700000000 +0000",
    GIT_EDITOR: ":",
    GIT_PAGER: "cat",
    GIT_MERGE_AUTOEDIT: "no",
  }

  const help = commandRequest(["git", "help", "--config"], "/accept-git", gitEnv)
  const names = await session.exec(help)
  expectCommandExit(names, help.argv, 0)
  assert(
    decoder.decode(names.stdout).includes("branch.<name>.remote\nbranch.autoSetupMerge\n"),
    "missing generated branch configuration names",
  )

  const init = commandRequest(["git", "init", "-b", "main"], "/accept-git", gitEnv)
  expectCommandExit(await session.exec(init), init.argv, 0)

  await session.filesystem.writeFile("/accept-git/note.txt", "initial\n")
  const add = commandRequest(["git", "add", "note.txt"], "/accept-git", gitEnv)
  expectCommandExit(await session.exec(add), add.argv, 0)

  const commit = commandRequest(["git", "commit", "-m", "initial"], "/accept-git", gitEnv)
  expectCommandExit(await session.exec(commit), commit.argv, 0)

  const log = commandRequest(["git", "log", "--format=%s", "-n", "1"], "/accept-git", gitEnv)
  const logRes = await session.exec(log)
  expectCommandExit(logRes, log.argv, 0)
  assert(decoder.decode(logRes.stdout) === "initial\n", "git log did not return initial commit")

  const status = commandRequest(["git", "status", "--porcelain"], "/accept-git", gitEnv)
  const result = await session.exec(status)
  expectCommandExit(result, status.argv, 0)
  expectBytes(result.stdout, "", "git status")
  expectBytes(result.stderr, "", "git status stderr")
}

async function runCoreutilsAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-coreutils")
  await session.filesystem.writeFile("/accept-coreutils/lines.txt", "beta\nalpha\nbeta\n")

  const echo = commandRequest(["echo", "-n", "waffle-ok"], "/accept-coreutils")
  expectExecution(await session.exec(echo), 0, "waffle-ok")

  const sort = commandRequest(["sort", "-u", "lines.txt"], "/accept-coreutils")
  expectExecution(await session.exec(sort), 0, "alpha\nbeta\n")

  const sha = commandRequest(["sha256sum", "lines.txt"], "/accept-coreutils")
  const shaRes = await session.exec(sha)
  expectCommandExit(shaRes, sha.argv, 0)
  assert(
    decoder.decode(shaRes.stdout).endsWith("  lines.txt\n"),
    `Unexpected sha256sum output: ${decoder.decode(shaRes.stdout)}`,
  )

  // dd runs its progress report and its alarm on threads of their own.
  await session.filesystem.writeFile("/accept-coreutils/dd.in", "threaded-dd-payload\n")
  const dd = commandRequest(["dd", "if=dd.in", "of=dd.out", "bs=8"], "/accept-coreutils")
  expectCommandExit(await session.exec(dd), dd.argv, 0)
  const ddOut = decoder.decode(await session.filesystem.readFile("/accept-coreutils/dd.out"))
  assert(ddOut === "threaded-dd-payload\n", `Unexpected dd output: ${JSON.stringify(ddOut)}`)
}

async function runFindutilsAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-find/sub")
  await session.filesystem.writeFile("/accept-find/sub/item.txt", "found\n")

  const find = commandRequest(["find", "sub", "-type", "f", "-print"], "/accept-find")
  expectExecution(await session.exec(find), 0, "sub/item.txt\n")

  const xargs = stdinCommandRequest(["xargs", "-n1", "find"], "sub\n", "/accept-find")
  const xargsRes = await session.exec(xargs)
  expectCommandExit(xargsRes, xargs.argv, 0)
  assert(
    decoder.decode(xargsRes.stdout) === "sub\nsub/item.txt\n",
    `Unexpected xargs+find output: ${JSON.stringify(decoder.decode(xargsRes.stdout))}`,
  )
}

async function runRipgrepAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  const dirs = ["dir1", "dir2", "dir3", "dir4"] as const
  for (const dir of dirs) {
    await session.filesystem.mkdirp(`/accept-rg/${dir}`)
    await session.filesystem.writeFile(`/accept-rg/${dir}/hit.txt`, `${dir}\nwaffle-hit\n`)
  }
  const expectedSorted = dirs.map((dir) => `${dir}/hit.txt:2:waffle-hit`)

  // Without a path rg would search its stdin, which is an empty pipe here.
  const rg = commandRequest(
    ["rg", "--no-heading", "-n", "--sort", "path", "waffle-hit"].concat(dirs),
    "/accept-rg",
  )
  expectExecution(await session.exec(rg), 0, `${expectedSorted.join("\n")}\n`)

  // `--sort` would make rg-threads search on one thread, so its lines are sorted here.
  const threaded = commandRequest(
    ["rg-threads", "-j2", "--no-heading", "-n", "waffle-hit"].concat(dirs),
    "/accept-rg",
  )
  const threadedResult = await session.exec(threaded)
  expectCommandExit(threadedResult, threaded.argv, 0)
  expectBytes(threadedResult.stderr, "", "rg-threads stderr")
  const actualSorted = decoder.decode(threadedResult.stdout).trim().split("\n").toSorted()
  assert(
    JSON.stringify(actualSorted) === JSON.stringify(expectedSorted),
    `Unexpected rg-threads output: ${JSON.stringify(actualSorted)}`,
  )
}

async function runSedAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  const replace = {
    ...stdinCommandRequest(["sed", "s/world/waffle/g"], "hello world\n"),
    executable: "/bin/sed",
  }
  expectExecution(await session.exec(replace), 0, "hello waffle\n")
}

const PYTHON_NET_SCRIPT = String.raw`import http.client, socket, sys

def names(infos):
    return " ".join(f"{family.name}:{address[0]}" for family, _, _, _, address in infos)

def resolution():
    stream = socket.SOCK_STREAM
    print("localhost:", names(socket.getaddrinfo("localhost", 80, type=stream)))
    print("numeric:", socket.getaddrinfo("192.0.2.1", 80, type=stream)[0][4])
    print("lab:", names(socket.getaddrinfo("a.test", 443, type=stream)))
    print("lab v4:", socket.gethostbyname("v4.test"))
    try:
        socket.getaddrinfo("nx.test", 80)
    except socket.gaierror as error:
        print("unknown:", error.errno == socket.EAI_NONAME, error.strerror)
    print("http/tcp:", socket.getservbyname("http", "tcp"))
    print("53/udp:", socket.getservbyport(53, "udp"))

def udp_echo():
    peer = ("198.51.100.7", 7000)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.settimeout(30)
        sock.sendto(b"python datagram", peer)
        data, source = sock.recvfrom(2048)
        print("unconnected:", data.decode(), source)
        sock.connect(peer)
        sock.send(b"connected datagram")
        print("connected:", sock.recv(2048).decode())

def udp_loopback(family, host):
    with socket.socket(family, socket.SOCK_DGRAM) as a, socket.socket(family, socket.SOCK_DGRAM) as b:
        a.bind((host, 0))
        b.bind((host, 0))
        b.sendto(b"ping", a.getsockname())
        data, source = a.recvfrom(64)
        a.sendto(data.upper(), source)
        reply, replier = b.recvfrom(64)
        print(f"{family.name} loopback:", reply.decode(), source == b.getsockname(), replier == a.getsockname())

def tcp():
    with socket.create_server(("127.0.0.1", 0)) as server:
        client = http.client.HTTPConnection("localhost", server.getsockname()[1], timeout=30)
        client.request("GET", "/hello")
        conn, _ = server.accept()
        with conn:
            request = b""
            while not request.endswith(b"\r\n\r\n"):
                request += conn.recv(1024)
            print("request:", request.split(b"\r\n", 1)[0].decode())
            body = b"hi from waffle"
            conn.sendall(b"HTTP/1.0 200 OK\r\nContent-Length: %d\r\n\r\n%s" % (len(body), body))
        response = client.getresponse()
        print("response:", response.status, response.read().decode())
        client.close()

def loopback():
    udp_loopback(socket.AF_INET, "127.0.0.1")
    udp_loopback(socket.AF_INET6, "::1")

{"resolution": resolution, "udp-echo": udp_echo, "loopback": loopback, "tcp": tcp}[sys.argv[1]]()
`

const PYTHON_NETWORK_CASES = [
  {
    mode: "resolution",
    stdout:
      "localhost: AF_INET6:::1 AF_INET:127.0.0.1\n" +
      "numeric: ('192.0.2.1', 80)\n" +
      "lab: AF_INET6:2001:db8::10 AF_INET:192.0.2.10\n" +
      "lab v4: 192.0.2.11\n" +
      "unknown: True Name does not resolve\n" +
      "http/tcp: 80\n" +
      "53/udp: domain\n",
  },
  {
    mode: "udp-echo",
    stdout: "unconnected: python datagram ('198.51.100.7', 7000)\nconnected: connected datagram\n",
  },
  {
    mode: "loopback",
    stdout: "AF_INET loopback: PING True True\nAF_INET6 loopback: PING True True\n",
  },
  {
    mode: "tcp",
    stdout: "request: GET /hello HTTP/1.1\nresponse: 200 hi from waffle\n",
  },
] as const

async function runPythonNetworkAcceptance(
  session: FamilyAcceptanceSession,
  pythonNetwork: PythonBrowserNetworkContext,
): Promise<void> {
  await session.filesystem.writeFile("/accept-python/net.py", PYTHON_NET_SCRIPT)
  for (const item of PYTHON_NETWORK_CASES) {
    // The session connects what it starts to the lab network.
    const run = await session.exec({
      executable: PYTHON_CONTRACT.installPath,
      argv: [PYTHON_CONTRACT.installPath, "/accept-python/net.py", item.mode],
      cwd: "/accept-python",
      env: { PYTHONDONTWRITEBYTECODE: "1", LC_ALL: "C.UTF-8" },
    })
    const stdout = decoder.decode(run.stdout)
    const stderr = decoder.decode(run.stderr)
    if (item.mode === KNOWN_NETWORK_GAP.mode) {
      const status = run.exit.kind === "exited" ? run.exit.code : -1
      assertKnownNetworkGap({ status, stdout, stderr })
      continue
    }
    assert(
      run.exit.kind === "exited" && run.exit.code === 0 && stderr === "" && stdout === item.stdout,
      `Python network mode ${item.mode} failed: exit=${JSON.stringify(run.exit)} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`,
    )
  }
  const asked = (name: string) => pythonNetwork.dns.callsFor(name).length
  assert(
    asked("localhost") === 0 && asked("192.0.2.1") === 0,
    "hosts/numeric resolution unexpectedly queried lab DNS",
  )
  for (const name of ["a.test", "v4.test", "nx.test"]) {
    assert(asked(name) > 0, `lab DNS record was never asked for ${name}`)
  }
  assert(
    pythonNetwork.udp.opened.length === 0,
    "A UDP association was opened although its known gap is open",
  )
  assert(await pythonNetwork.udp.allClosed(30_000), "Python UDP association outlived its socket")
}

async function runPythonScriptAcceptance(
  session: FamilyAcceptanceSession,
  name: string,
  { script, stdout: expected }: { readonly script: string; readonly stdout: string },
): Promise<void> {
  const path = `/accept-python/${name}.py`
  await session.filesystem.writeFile(path, script)
  const run = await session.runtime.run(PYTHON_CONTRACT.installPath, [path], {
    cwd: "/accept-python",
    env: { PYTHONDONTWRITEBYTECODE: "1" },
    deadlineMs: 60_000,
  })
  const stdout = decoder.decode(run.stdout.bytes)
  const stderr = decoder.decode(run.stderr.bytes)
  assert(
    run.exit?.kind === "exited" && run.exit.code === 0 && stdout === expected,
    `Python ${name} failed: exit=${JSON.stringify(run.exit)} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`,
  )
}

async function runPythonSubprocessAcceptance(
  session: FamilyAcceptanceSession,
  modes: readonly SubprocessMode[],
): Promise<void> {
  await session.filesystem.mkdirp("/accept-python")
  await session.filesystem.writeFile("/accept-python/children.py", subprocessCases.script)
  for (const { mode, stdout } of modes) {
    const run = await session.runtime.run(
      PYTHON_CONTRACT.installPath,
      ["/accept-python/children.py", mode],
      { cwd: "/accept-python", env: { PYTHONDONTWRITEBYTECODE: "1" }, deadlineMs: 120_000 },
    )
    const actual = decoder.decode(run.stdout.bytes)
    const stderr = decoder.decode(run.stderr.bytes)
    assert(
      run.exit?.kind === "exited" &&
        run.exit.code === 0 &&
        stderr === "" &&
        actual === `${stdout.join("\n")}\n`,
      `Python subprocess mode ${mode} failed: exit=${JSON.stringify(run.exit)} stdout=${JSON.stringify(actual)} stderr=${JSON.stringify(stderr)}`,
    )
  }
}

async function runPythonAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-python")
  await session.filesystem.writeFile("/accept-python/input.txt", "hello-python\n")

  const core = await session.runtime.run(
    PYTHON_CONTRACT.installPath,
    [
      "-c",
      'import json,math,os,pathlib,sys; print(sys.executable); print(os.getcwd()); print(os.environ.get("PWD")); print(json.dumps({"sum": math.isqrt(49), "text": pathlib.Path("input.txt").read_text().strip()}))',
    ],
    {
      cwd: "/accept-python",
      env: { PYTHONDONTWRITEBYTECODE: "1", PWD: "/stale-pwd" },
      deadlineMs: 60_000,
    },
  )
  assert(
    core.exit?.kind === "exited" && core.exit.code === 0,
    `Python core run failed: ${JSON.stringify(core.exit)} stderr=${decoder.decode(core.stderr.bytes)}`,
  )
  assert(
    decoder.decode(core.stdout.bytes) ===
      `${PYTHON_CONTRACT.installPath}\n/accept-python\n/stale-pwd\n{"sum": 7, "text": "hello-python"}\n`,
    `Unexpected Python core stdout: ${JSON.stringify(decoder.decode(core.stdout.bytes))}`,
  )

  for (const alias of PYTHON_CONTRACT.aliases) {
    const aliasRun = await session.runtime.run(
      alias,
      [
        "-c",
        'import sys; print(sys.stdin.read().upper(), end=""); print("py-err", file=sys.stderr); sys.exit(7)',
      ],
      {
        cwd: "/accept-python",
        env: { PYTHONDONTWRITEBYTECODE: "1" },
        stdin: encoder.encode("alias ok\n"),
        deadlineMs: 60_000,
      },
    )
    assert(
      aliasRun.exit?.kind === "exited" &&
        aliasRun.exit.code === 7 &&
        decoder.decode(aliasRun.stdout.bytes) === "ALIAS OK\n" &&
        decoder.decode(aliasRun.stderr.bytes) === "py-err\n",
      `Python alias ${alias} failed: exit=${JSON.stringify(aliasRun.exit)}`,
    )
  }

  await runPythonScriptAcceptance(session, "async-servers", asyncioCase)
  await runPythonScriptAcceptance(session, "sqlite-patterns", sqlitePatternsCase)
  await runPythonSubprocessAcceptance(session, subprocessCases.modes)
  assert(
    session.pythonNetwork !== undefined,
    "Python browser acceptance requires in-page DNS and UDP egress context",
  )
  await runPythonNetworkAcceptance(session, session.pythonNetwork)
}

const BASE_FAMILY_ACCEPTANCE_CASES: readonly FamilyAcceptanceCase[] = [
  {
    name: "Fastfetch reads the guest OS and stock config",
    family: FAMILY.FASTFETCH,
    run: runFastfetchAcceptance,
  },
  { name: "awk field sum and error exit", family: "awk", run: runAwkAcceptance },
  ...binutilsAcceptanceCases,
  {
    name: "btop command discovery, help and config error",
    family: FAMILY.BTOP,
    run: runBtopAcceptance,
  },
  {
    name: "coreutils echo, sort, sha256sum, and threaded dd",
    family: "coreutils",
    run: runCoreutilsAcceptance,
  },
  { name: "diffutils unified diff and cmp", family: "diffutils", run: runDiffutilsAcceptance },
  {
    name: "findutils find traversal and xargs spawn",
    family: "findutils",
    run: runFindutilsAcceptance,
  },
  {
    name: "git-wasi isolated repo init/add/commit/log",
    family: "git-wasi",
    run: runGitWasiAcceptance,
  },
]

const TAIL_FAMILY_ACCEPTANCE_CASES: readonly FamilyAcceptanceCase[] = [
  { name: "grep stdin match and non-match", family: "grep", run: runGrepAcceptance },
  { name: "jq json filter and syntax error", family: "jq", run: runJqAcceptance },
  {
    name: "python lazy stdlib, aliases, sockets, and DNS",
    family: "python",
    run: runPythonAcceptance,
  },
  {
    name: "python subprocess below a lowered descriptor limit",
    family: "python",
    needs: ["dash"],
    run: (session) => runPythonSubprocessAcceptance(session, subprocessCases.shellModes),
  },
  {
    name: "ripgrep single-threaded rg and threaded rg-threads",
    family: "ripgrep",
    run: runRipgrepAcceptance,
  },
  { name: "sed stream substitution", family: "sed", run: runSedAcceptance },
  { name: "tar gzip create and extract roundtrip", family: "tar", run: runTarAcceptance },
]

export const CANONICAL_FAMILY_ACCEPTANCE_CASES: readonly FamilyAcceptanceCase[] =
  BASE_FAMILY_ACCEPTANCE_CASES.concat(
    awkProcessCases,
    gitThreadCases,
    initHostctlAcceptanceCases,
    initShutdownAcceptanceCases,
    shellAcceptanceCases,
    coreutilsAcceptanceCases,
    diffutilsAcceptanceCases,
    fileAcceptanceCases,
    grepAcceptanceCases,
    gzipAcceptanceCases,
    lessAcceptanceCases,
    libarchiveCases,
    patchAcceptanceCases,
    sedAcceptanceCases,
    TAIL_FAMILY_ACCEPTANCE_CASES,
    sqlite3AcceptanceCases,
    treeAcceptanceCases,
    utilLinuxAcceptanceCases,
    xanAcceptanceCases,
    yqAcceptanceCases,
  )

export function acceptanceCasesForFamilies(
  families: readonly KnownFamily[],
): FamilyAcceptanceCase[] {
  const selected = new Set<KnownFamily>(families)
  return CANONICAL_FAMILY_ACCEPTANCE_CASES.filter((entry) =>
    ([entry.family] as readonly KnownFamily[])
      .concat(entry.needs ?? [])
      .every((family) => selected.has(family)),
  )
}
