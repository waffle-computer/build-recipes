import assert from "node:assert/strict"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "bun:test"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import type { ProgramPackage } from "@waffle-os/runtime/programs"
import {
  closed,
  RedirectKind,
  Signal,
  type LaunchRequest,
  type Redirect,
} from "../../../tools/acceptance/launch.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import {
  openInput,
  withProgramAcceptance,
  type Execution,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
import { programTarget, utilityNames } from "../scripts/programs.ts"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"

const artifactDirectory = process.env.UTILITIES_ARTIFACTS
/** dd runs threaded, and `dd-wasi.test.ts` qualifies it. */
const qualifiedNames = utilityNames.filter((name) => programTarget(name) !== WASI_THREADS_TARGET)
const decoder = new TextDecoder()
const encoder = new TextEncoder()
/** Enough for a program to start and to wait for its input. */
const READ_SETTLE_MS = 100
const STDIN = 0
const STDOUT = 1
/** The descriptor that a test reads through `/dev/fd/7`. */
const EXTRA = 7
const unheard: Redirect = { kind: RedirectKind.BROKEN_PIPE, fd: STDOUT }

const inputFile = (path: string, offset = 0): Redirect[] => [
  { kind: RedirectKind.READ, fd: STDIN, path, offset },
]

function guestUrl(name: string, packaged: URL | undefined) {
  if (artifactDirectory) return pathToFileURL(resolve(artifactDirectory, `${name}.wasm`))
  assert.ok(packaged, `coreutils has no packaged guest for ${name}`)
  return packaged
}

function utilitiesPackage(loaded: string[]): ProgramPackage {
  const coreutils = loadCoreutilsPrograms({ only: qualifiedNames })
  const registered = coreutils.pick(...qualifiedNames)
  return {
    name: "coreutils-utilities",
    programs: qualifiedNames.map((name, index) => {
      const program = registered.programs[index]
      assert.ok(program && program.path === `/usr/bin/${name}`, name)
      const url = guestUrl(name, program.wasm)
      return {
        path: program.path,
        aliases: program.aliases,
        prepared: program.prepared,
        source: async () => {
          loaded.push(name)
          const response = await fetch(url)
          assert.ok(response.ok, `Cannot fetch utility artifact: ${name}`)
          return new Uint8Array(await response.arrayBuffer())
        },
      }
    }),
  }
}

interface ExecOptions {
  readonly cwd?: string
  readonly env?: Record<string, string>
  readonly stdin?: LaunchRequest["stdin"]
  readonly closed?: readonly number[]
  readonly redirects?: readonly Redirect[]
  readonly before?: readonly (readonly string[])[]
  readonly executable?: string
}

function execUtility(
  session: FamilyAcceptanceSession,
  argv: readonly [string, ...string[]],
  options: ExecOptions = {},
): Promise<Execution> {
  return session.exec(utilityRequest(argv, options))
}

function utilityRequest(
  argv: readonly [string, ...string[]],
  options: ExecOptions = {},
): LaunchRequest {
  const cwd = options.cwd ?? "/"
  return {
    executable: options.executable ?? `/usr/bin/${argv[0]}`,
    argv,
    cwd,
    env: options.env ?? { PATH: "/usr/bin:/bin", PWD: cwd, LC_ALL: "C", TZ: "UTC" },
    stdin: options.stdin,
    redirects: closed(...(options.closed ?? [])).concat(options.redirects ?? []),
    before: options.before,
  }
}

function expectOk(result: Execution, expected: string | Uint8Array, label: string) {
  assert.equal(result.exit.kind, "exited", `${label}: ${JSON.stringify(result.exit)}`)
  assert.equal(result.exit.code, 0, `${label}: stderr=${decoder.decode(result.stderr)}`)
  const wanted = typeof expected === "string" ? encoder.encode(expected) : expected
  assert.deepEqual(result.stdout, wanted, label)
  assert.equal(
    result.stderr.length,
    0,
    `${label}: unexpected stderr=${decoder.decode(result.stderr)}`,
  )
}

function expectFail(result: Execution, code: number, label: string) {
  assert.equal(result.exit.kind, "exited", `${label}: ${JSON.stringify(result.exit)}`)
  assert.equal(result.exit.code, code, `${label}: expected ${code}, got ${result.exit.code}`)
}

/** No SIGINT handler: the default action ends the process, and a shell reports 128 + SIGINT. */
function expectInterrupted(exit: Execution["exit"], label: string) {
  assert.deepEqual(
    exit,
    { kind: "signaled", code: Signal.SIGINT, status: 128 + Signal.SIGINT },
    `${label} SIGINT exit: ${JSON.stringify(exit)}`,
  )
}

function expectBrokenPipe(result: Execution, label: string) {
  assert.equal(result.exit.kind, "signaled", `${label}: ${JSON.stringify(result.exit)}`)
  assert.equal(
    result.exit.code,
    13,
    `${label}: expected SIGPIPE (13), got ${result.exit.code} stderr=${JSON.stringify(decoder.decode(result.stderr))}`,
  )
  assert.equal(
    result.exit.status,
    141,
    `${label}: expected status 141, got ${result.exit.status} stderr=${JSON.stringify(decoder.decode(result.stderr))}`,
  )
  assert.equal(
    result.stderr.length,
    0,
    `${label}: unexpected stderr=${JSON.stringify(decoder.decode(result.stderr))}`,
  )
}

async function testCat(session: FamilyAcceptanceSession) {
  await session.filesystem.writeFile("/cat-a", Uint8Array.from([0x00, 0x61, 0xff, 0x0a]))
  await session.filesystem.writeFile("/cat-b", "line1\n\n\nline2\t!\n")
  await session.filesystem.writeFile("/cat-empty", "")
  await session.filesystem.mkdirp("/cat-dir")

  expectOk(
    await execUtility(session, ["cat", "/cat-a"], { executable: "/bin/cat" }),
    Uint8Array.from([0x00, 0x61, 0xff, 0x0a]),
    "cat binary via /bin alias",
  )
  expectOk(
    await execUtility(session, ["cat", "-n", "-s", "-T", "-E", "/cat-b"]),
    "     1\tline1$\n     2\t$\n     3\tline2^I!$\n",
    "cat flags -n -s -T -E",
  )
  expectOk(await execUtility(session, ["cat", "/dev/null"]), "", "cat /dev/null")
  expectOk(
    await execUtility(session, ["cat", "/dev/stdin"], { stdin: "from-stdin\n" }),
    "from-stdin\n",
    "cat /dev/stdin",
  )
  expectOk(
    await execUtility(session, ["cat", "-"], { stdin: "dash-stdin\n" }),
    "dash-stdin\n",
    "cat -",
  )

  await session.filesystem.writeFile("/cat-pipe", "from-fd7\n")
  expectOk(
    await execUtility(session, ["cat", "/dev/fd/7"], {
      redirects: [{ kind: RedirectKind.PIPE, fd: EXTRA, path: "/cat-pipe" }],
    }),
    "from-fd7\n",
    "cat /dev/fd/7 pipe",
  )
  expectFail(
    await execUtility(session, ["cat", "/dev/fd/7"], {
      redirects: [{ kind: RedirectKind.READ, fd: EXTRA, path: "/cat-dir" }],
    }),
    1,
    "cat /dev/fd/7 directory",
  )

  expectFail(await execUtility(session, ["cat", "/cat-dir"]), 1, "cat directory")
  expectFail(await execUtility(session, ["cat", "/dev/fd/5"]), 1, "cat unbound /dev/fd/5")
  expectFail(await execUtility(session, ["cat", "missing/../cat-b"]), 1, "cat missing parent")
  expectFail(await execUtility(session, ["cat", "cat-b/"]), 1, "cat trailing slash on file")

  const continued = await execUtility(session, ["cat", "/does-not-exist", "/cat-b"])
  expectFail(continued, 1, "cat missing continues")
  assert.equal(decoder.decode(continued.stdout), "line1\n\n\nline2\t!\n")
  assert.match(decoder.decode(continued.stderr), /cat: \/does-not-exist:/)

  const version = await execUtility(session, ["cat", "--version"])
  expectOk(version, version.stdout, "cat --version")
  assert.match(decoder.decode(version.stdout), /0\.13\.0/)

  // Closed descriptor matrix for cat.
  expectFail(await execUtility(session, ["cat"], { closed: [0] }), 1, "cat closed stdin")
  expectFail(await execUtility(session, ["cat", "-n"], { closed: [0] }), 1, "cat -n closed stdin")
  expectFail(
    await execUtility(session, ["cat", "/cat-b", "-"], { closed: [0] }),
    1,
    "cat file then closed stdin",
  )
  expectFail(
    await execUtility(session, ["cat", "/dev/stdin"], { closed: [0] }),
    1,
    "cat /dev/stdin closed stdin",
  )
  expectOk(
    await execUtility(session, ["cat", "/cat-b"], { closed: [0] }),
    "line1\n\n\nline2\t!\n",
    "cat named file with closed stdin",
  )
  expectFail(await execUtility(session, ["cat", "/cat-b"], { closed: [1] }), 1, "cat closed stdout")
  expectFail(
    await execUtility(session, ["cat", "-n", "/cat-b"], { closed: [1] }),
    1,
    "cat -n closed stdout",
  )
  expectFail(
    await execUtility(session, ["cat", "--help"], { closed: [1] }),
    1,
    "cat --help closed stdout",
  )
  expectOk(
    await execUtility(session, ["cat", "/cat-empty"], { closed: [1] }),
    "",
    "cat empty closed stdout",
  )
}

async function testMkdir(session: FamilyAcceptanceSession) {
  await session.filesystem.writeFile("/mk-regular", "file\n")

  expectOk(await execUtility(session, ["mkdir", "/mk-def"]), "", "mkdir default")
  assert.equal((await session.filesystem.stat("/mk-def"))?.mode, 0o755)

  expectOk(await execUtility(session, ["mkdir", "-m", "0750", "/mk-750"]), "", "mkdir -m 0750")
  assert.equal((await session.filesystem.stat("/mk-750"))?.mode, 0o750)

  expectOk(await execUtility(session, ["mkdir", "-m", "0500", "/mk-500"]), "", "mkdir -m 0500")
  assert.equal((await session.filesystem.stat("/mk-500"))?.mode, 0o500)
  expectFail(
    await execUtility(session, ["mkdir", "/mk-500/child"]),
    1,
    "mkdir in 0500 parent denied",
  )

  expectOk(await execUtility(session, ["mkdir", "-m", "a=rx", "/mk-sym"]), "", "mkdir -m a=rx")
  assert.equal((await session.filesystem.stat("/mk-sym"))?.mode, 0o555)

  expectOk(await execUtility(session, ["mkdir", "-m", "1777", "/mk-sticky"]), "", "mkdir -m 1777")
  assert.equal((await session.filesystem.stat("/mk-sticky"))?.mode, 0o1777)

  expectOk(
    await execUtility(session, ["mkdir", "-p", "-m", "0500", "/mk-tree/parent/leaf"]),
    "",
    "mkdir -p -m leaf only",
  )
  assert.equal((await session.filesystem.stat("/mk-tree"))?.mode, 0o755)
  assert.equal((await session.filesystem.stat("/mk-tree/parent"))?.mode, 0o755)
  assert.equal((await session.filesystem.stat("/mk-tree/parent/leaf"))?.mode, 0o500)

  // Existing dir under -p keeps its original mode.
  expectOk(
    await execUtility(session, ["mkdir", "-p", "-m", "0700", "/mk-def"]),
    "",
    "mkdir -p existing preserves mode",
  )
  assert.equal((await session.filesystem.stat("/mk-def"))?.mode, 0o755)

  // Unsupported mode bits must fail before mutating the filesystem and leave no default leaf behind,
  // including across retries and with -p.
  expectFail(
    await execUtility(session, ["mkdir", "-m", "4755", "/mk-suid"]),
    1,
    "mkdir -m 4755 ENOTSUP",
  )
  assert.equal(await session.filesystem.lookup("/mk-suid"), undefined)
  expectFail(
    await execUtility(session, ["mkdir", "-m", "4755", "/mk-suid"]),
    1,
    "mkdir -m 4755 retry ENOTSUP",
  )
  assert.equal(await session.filesystem.lookup("/mk-suid"), undefined)

  expectFail(
    await execUtility(session, ["mkdir", "-m", "2755", "/mk-sgid"]),
    1,
    "mkdir -m 2755 ENOTSUP",
  )
  assert.equal(await session.filesystem.lookup("/mk-sgid"), undefined)

  expectFail(
    await execUtility(session, ["mkdir", "-m", "u+s", "/mk-us"]),
    1,
    "mkdir -m u+s ENOTSUP",
  )
  assert.equal(await session.filesystem.lookup("/mk-us"), undefined)

  expectFail(
    await execUtility(session, ["mkdir", "-p", "-m", "4755", "/mk-suid-p/leaf"]),
    1,
    "mkdir -p -m 4755 ENOTSUP",
  )
  assert.equal(await session.filesystem.lookup("/mk-suid-p"), undefined)
  assert.equal(await session.filesystem.lookup("/mk-suid-p/leaf"), undefined)
  expectFail(
    await execUtility(session, ["mkdir", "-p", "-m", "4755", "/mk-suid-p/leaf"]),
    1,
    "mkdir -p -m 4755 retry ENOTSUP",
  )
  assert.equal(await session.filesystem.lookup("/mk-suid-p"), undefined)
  assert.equal(await session.filesystem.lookup("/mk-suid-p/leaf"), undefined)

  expectFail(
    await execUtility(session, ["mkdir", "-p", "-m", "4755", "/mk-def"]),
    1,
    "mkdir -p -m 4755 existing dir ENOTSUP",
  )
  assert.equal((await session.filesystem.stat("/mk-def"))?.mode, 0o755)

  expectFail(
    await execUtility(session, ["mkdir", "-m", "notamode", "/mk-bad"]),
    1,
    "mkdir invalid mode",
  )
  assert.equal(await session.filesystem.lookup("/mk-bad"), undefined)

  // Regular file before parent component regression.
  expectFail(
    await execUtility(session, ["mkdir", "-p", "/mk-regular/../mk-escape"]),
    1,
    "mkdir -p regular file parent",
  )
  assert.equal(await session.filesystem.lookup("/mk-escape"), undefined)

  // Trailing dot and slash.
  expectOk(await execUtility(session, ["mkdir", "/mk-dot/."]), "", "mkdir trailing dot")
  assert.equal((await session.filesystem.lookup("/mk-dot"))?.kind, "dir")
  expectOk(
    await execUtility(session, ["mkdir", "-m", "0750", "/mk-slash/"]),
    "",
    "mkdir trailing slash",
  )
  assert.equal((await session.filesystem.stat("/mk-slash"))?.mode, 0o750)

  // Verbose + closed descriptor behavior.
  const verbose = await execUtility(session, ["mkdir", "-v", "/mk-verb"])
  expectOk(verbose, "mkdir: created directory '/mk-verb'\n", "mkdir -v")
  expectOk(
    await execUtility(session, ["mkdir", "/mk-closed-in"], { closed: [0] }),
    "",
    "mkdir closed stdin",
  )
  expectOk(
    await execUtility(session, ["mkdir", "/mk-closed-out"], { closed: [1] }),
    "",
    "mkdir closed stdout quiet",
  )
  expectFail(
    await execUtility(session, ["mkdir", "-v", "/mk-closed-out-v"], { closed: [1] }),
    1,
    "mkdir -v closed stdout",
  )
  expectFail(
    await execUtility(session, ["mkdir", "--help"], { closed: [1] }),
    1,
    "mkdir --help closed stdout",
  )
}

async function testSeq(session: FamilyAcceptanceSession) {
  expectOk(await execUtility(session, ["seq", "3"]), "1\n2\n3\n", "seq 3")
  expectOk(await execUtility(session, ["seq", "-w", "8", "10"]), "08\n09\n10\n", "seq -w")
  expectOk(
    await execUtility(session, ["seq", "-s", ",", "-t", "!\n", "1", "2", "5"]),
    "1,3,5!\n",
    "seq -s -t",
  )
  expectOk(
    await execUtility(session, ["seq", "0", "0.5", "1.5"]),
    "0.0\n0.5\n1.0\n1.5\n",
    "seq floats",
  )
  expectOk(await execUtility(session, ["seq", "-f", "n=%02g", "2"]), "n=01\nn=02\n", "seq -f")
  expectOk(await execUtility(session, ["seq", "5", "1"]), "", "seq empty range")
  expectFail(await execUtility(session, ["seq", "1", "0", "5"]), 1, "seq zero increment")
  expectFail(await execUtility(session, ["seq", "nope"]), 1, "seq invalid operand")

  const version = await execUtility(session, ["seq", "--version"])
  expectOk(version, version.stdout, "seq --version")
  assert.match(decoder.decode(version.stdout), /0\.13\.0/)

  // Closed descriptors.
  expectOk(await execUtility(session, ["seq", "2"], { closed: [0] }), "1\n2\n", "seq closed stdin")
  expectFail(await execUtility(session, ["seq", "3"], { closed: [1] }), 1, "seq closed stdout")
  expectFail(
    await execUtility(session, ["seq", "--version"], { closed: [1] }),
    1,
    "seq --version closed stdout",
  )
  expectOk(
    await execUtility(session, ["seq", "5", "1"], { closed: [1] }),
    "",
    "seq empty closed stdout",
  )
}

async function testHead(session: FamilyAcceptanceSession) {
  await session.filesystem.writeFile("/head-small", "one\ntwo\nthree\nfour\n")
  const largePayload = encoder.encode("0000\n" + "aaaa\n".repeat(20_000) + "last\n")
  await session.filesystem.writeFile("/head-large", largePayload)

  // Basic flags + 0.13.0 GNU-quoted stdin header.
  expectOk(
    await execUtility(session, ["head", "-v", "-n1", "-"], { stdin: "one\ntwo\n" }),
    "==> 'standard input' <==\none\n",
    "head -v stdin header",
  )
  expectOk(
    await execUtility(session, ["head", "-z", "-n2"], { stdin: "a\0b\0c" }),
    "a\0b\0",
    "head -z",
  )
  expectOk(
    await execUtility(session, ["head", "-c3"], {
      stdin: Uint8Array.from([0xff, 0x00, 0x61, 0x62]),
    }),
    Uint8Array.from([0xff, 0x00, 0x61]),
    "head -c binary",
  )
  expectOk(await execUtility(session, ["head", "/dev/null"]), "", "head /dev/null")

  const version = await execUtility(session, ["head", "--version"])
  expectOk(version, version.stdout, "head --version")
  assert.match(decoder.decode(version.stdout), /0\.13\.0/)

  // 1. Seekable stdin continuation across separate processes sharing one file descriptor.
  expectOk(
    await execUtility(session, ["tail", "-n+1"], {
      redirects: inputFile("/head-small"),
      before: [
        ["head", "-n1"],
        ["head", "-n1"],
      ],
    }),
    "one\ntwo\nthree\nfour\n",
    "tail continuation after two heads",
  )

  // 2. Repeated '-' operands in one head process on a seekable file.
  expectOk(
    await execUtility(session, ["head", "-q", "-n1", "-", "-"], {
      redirects: inputFile("/head-small"),
    }),
    "one\ntwo\n",
    "head -q -n1 - - seekable",
  )

  // 3. Byte-mode sequential continuation.
  expectOk(
    await execUtility(session, ["head", "-c3"], {
      redirects: inputFile("/head-small"),
      before: [["head", "-c3"]],
    }),
    "one\ntw",
    "head -c3 twice",
  )

  // 4. Large (> 64 KiB) seekable file at nonzero offset = 5 with negative line & byte counts.
  const middle = "aaaa\n".repeat(20_000)
  const largeFrom5 = inputFile("/head-large", 5)
  for (const count of [
    ["-n", "-1"],
    ["-c", "-5"],
  ]) {
    const allButLast = ["head"].concat(count)
    expectOk(
      await execUtility(session, ["head", ...count], { redirects: largeFrom5 }),
      middle,
      `head ${count.join(" ")} from nonzero offset`,
    )
    expectOk(
      await execUtility(session, ["cat"], { redirects: largeFrom5, before: [allButLast] }),
      `${middle}last\n`,
      `cat remainder after large head ${count.join(" ")}`,
    )
  }
  expectOk(
    await execUtility(session, ["head", "-n", "-1"], {
      redirects: largeFrom5,
      before: [["head", "-n", "-1"], ["cat"]],
    }),
    `${middle}last\n`,
    "head -n -1 at EOF",
  )

  // 5. Live open pipe: head -n0 leaves data, head -n1 returns immediately while writer stays open.
  const live = openInput()
  const first = session.exec(
    utilityRequest(["head", "-n1"], { stdin: live.stdin, before: [["head", "-n0"]] }),
  )
  await live.write("alpha\nbeta\n")
  expectOk(await first, "alpha\n", "head -n1 live pipe")

  // 6. Pipe interruption with SIGINT.
  const waiting = session.spawn(utilityRequest(["head", "-n1"], { stdin: openInput().stdin }))
  await Bun.sleep(READ_SETTLE_MS)
  await waiting.signal(Signal.SIGINT)
  expectInterrupted(await waiting.exit, "head")

  // 7. Closed descriptors.
  expectFail(
    await execUtility(session, ["head", "-n1"], { closed: [0] }),
    1,
    "head -n1 closed stdin",
  )
  expectFail(
    await execUtility(session, ["head", "-n0"], { closed: [0] }),
    1,
    "head -n0 closed stdin",
  )
  expectFail(
    await execUtility(session, ["head", "-n1", "/head-small", "-"], { closed: [0] }),
    1,
    "head file then closed stdin",
  )
  expectOk(
    await execUtility(session, ["head", "-n1", "/head-small"], { closed: [0] }),
    "one\n",
    "head named file closed stdin",
  )
  expectFail(
    await execUtility(session, ["head", "-n1", "/head-small"], { closed: [1] }),
    1,
    "head closed stdout",
  )
  expectFail(
    await execUtility(session, ["head", "--help"], { closed: [1] }),
    1,
    "head --help closed stdout",
  )
  expectOk(
    await execUtility(session, ["head", "-n0", "/head-small"], { closed: [1] }),
    "",
    "head -n0 closed stdout",
  )
}

async function testTail(session: FamilyAcceptanceSession) {
  await session.filesystem.writeFile("/tail-small", "a\nb\nc\nd\n")
  const large = encoder.encode("row\n".repeat(25_000) + "penultimate\nfinal\n")
  await session.filesystem.writeFile("/tail-large", large)
  await session.filesystem.mkdirp("/tail-dir")

  expectOk(await execUtility(session, ["tail", "-n2", "/tail-small"]), "c\nd\n", "tail -n2")
  expectOk(await execUtility(session, ["tail", "-n+3", "/tail-small"]), "c\nd\n", "tail -n+3")
  expectOk(await execUtility(session, ["tail", "-c4", "/tail-small"]), "c\nd\n", "tail -c4")
  expectOk(
    await execUtility(session, ["tail", "-n2", "/tail-large"]),
    "penultimate\nfinal\n",
    "tail >64KiB bounded_tail",
  )
  expectOk(await execUtility(session, ["tail", "/dev/null"]), "", "tail /dev/null")
  expectOk(
    await execUtility(session, ["tail", "-n1", "/dev/stdin"], { stdin: "x\ny\n" }),
    "y\n",
    "tail /dev/stdin",
  )

  await session.filesystem.writeFile("/tail-pipe", "p1\np2\np3\n")
  expectOk(
    await execUtility(session, ["tail", "-n2", "/dev/fd/7"], {
      redirects: [{ kind: RedirectKind.PIPE, fd: EXTRA, path: "/tail-pipe" }],
    }),
    "p2\np3\n",
    "tail /dev/fd/7 pipe",
  )
  expectFail(
    await execUtility(session, ["tail", "/dev/fd/7"], {
      redirects: [{ kind: RedirectKind.READ, fd: EXTRA, path: "/tail-dir" }],
    }),
    1,
    "tail /dev/fd/7 dir",
  )

  expectFail(await execUtility(session, ["tail", "/tail-dir"]), 1, "tail directory")
  expectFail(await execUtility(session, ["tail", "-f", "/tail-small"]), 1, "tail -f unsupported")
  expectFail(await execUtility(session, ["tail", "-F", "-"]), 1, "tail -F - unsupported")

  const version = await execUtility(session, ["tail", "--version"])
  expectOk(version, version.stdout, "tail --version")
  assert.match(decoder.decode(version.stdout), /0\.13\.0/)

  // Live open pipe: tail -n0 exits immediately without waiting for writer close!
  expectOk(
    await execUtility(session, ["tail", "-n0"], { stdin: openInput().stdin }),
    "",
    "tail -n0 exits immediately on open pipe",
  )

  // Live streamed multi-chunk pipe + SIGINT interruption.
  const stream = openInput()
  const streamed = session.exec(utilityRequest(["tail", "-n2"], { stdin: stream.stdin }))
  await stream.write("s1\ns2\n")
  await stream.write("s3\ns4\n")
  await stream.close()
  expectOk(await streamed, "s3\ns4\n", "tail of a stream")

  const pending = openInput()
  const waiting = session.spawn(utilityRequest(["tail", "-n1"], { stdin: pending.stdin }))
  await pending.write("pending\n")
  await Bun.sleep(READ_SETTLE_MS)
  await waiting.signal(Signal.SIGINT)
  expectInterrupted(await waiting.exit, "tail")

  // Closed descriptors.
  expectFail(
    await execUtility(session, ["tail", "-n1"], { closed: [0] }),
    1,
    "tail -n1 closed stdin",
  )
  expectFail(
    await execUtility(session, ["tail", "/dev/stdin"], { closed: [0] }),
    1,
    "tail /dev/stdin closed stdin",
  )
  expectFail(
    await execUtility(session, ["tail", "-n1", "/tail-small", "-"], { closed: [0] }),
    1,
    "tail file then closed stdin",
  )
  expectOk(
    await execUtility(session, ["tail", "-n0"], { closed: [0] }),
    "",
    "tail -n0 closed stdin",
  )
  expectOk(
    await execUtility(session, ["tail", "-n1", "/tail-small"], { closed: [0] }),
    "d\n",
    "tail named file closed stdin",
  )
  expectFail(
    await execUtility(session, ["tail", "-n1", "/tail-small"], { closed: [1] }),
    1,
    "tail closed stdout",
  )
  expectFail(
    await execUtility(session, ["tail", "-n1", "/tail-large"], { closed: [1] }),
    1,
    "tail bounded_tail closed stdout",
  )
  expectFail(
    await execUtility(session, ["tail", "--help"], { closed: [1] }),
    1,
    "tail --help closed stdout",
  )
  expectOk(
    await execUtility(session, ["tail", "-n0", "/tail-small"], { closed: [1] }),
    "",
    "tail -n0 closed stdout",
  )
}

async function testBrokenStdoutPipe(session: FamilyAcceptanceSession) {
  expectBrokenPipe(
    await execUtility(session, ["cat", "/cat-b"], { redirects: [unheard] }),
    "cat EPIPE 141",
  )
  const missingThenPresent = await execUtility(session, ["cat", "/does-not-exist", "/cat-b"], {
    redirects: [unheard],
  })
  assert.equal(
    missingThenPresent.exit.kind,
    "signaled",
    `cat /does-not-exist /cat-b EPIPE 141: ${JSON.stringify(missingThenPresent.exit)}`,
  )
  assert.equal(missingThenPresent.exit.code, 13)
  assert.equal(missingThenPresent.exit.status, 141)
  assert.equal(missingThenPresent.stdout.length, 0)
  const missingThenPresentErr = decoder.decode(missingThenPresent.stderr)
  assert.match(missingThenPresentErr, /cat: \/does-not-exist:/)
  assert.doesNotMatch(missingThenPresentErr, /Broken pipe/i)

  const missingThenEmpty = await execUtility(session, ["cat", "/does-not-exist", "/cat-empty"], {
    redirects: [unheard],
  })
  expectFail(missingThenEmpty, 1, "cat /does-not-exist /cat-empty broken pipe exits 1")
  assert.equal(missingThenEmpty.stdout.length, 0)
  assert.match(decoder.decode(missingThenEmpty.stderr), /cat: \/does-not-exist:/)

  expectBrokenPipe(
    await execUtility(session, ["cat", "/cat-b", "/does-not-exist"], { redirects: [unheard] }),
    "cat /cat-b /does-not-exist EPIPE stops before later missing operand",
  )
  expectBrokenPipe(
    await execUtility(session, ["seq", "3"], { redirects: [unheard] }),
    "seq small EPIPE 141",
  )
  expectBrokenPipe(
    await execUtility(session, ["seq", "1", "100000"], { redirects: [unheard] }),
    "seq large EPIPE 141",
  )
  expectBrokenPipe(
    await execUtility(session, ["tail", "-n2", "/tail-small"], { redirects: [unheard] }),
    "tail EPIPE 141",
  )
  expectBrokenPipe(
    await execUtility(session, ["head", "-n1", "/head-small"], { redirects: [unheard] }),
    "head EPIPE 141",
  )
  expectOk(
    await execUtility(session, ["cat", "/cat-empty"], { redirects: [unheard] }),
    "",
    "cat empty on broken pipe exits 0",
  )
  expectOk(
    await execUtility(session, ["seq", "5", "1"], { redirects: [unheard] }),
    "",
    "seq empty on broken pipe exits 0",
  )
  expectOk(
    await execUtility(session, ["tail", "-n0", "/tail-small"], { redirects: [unheard] }),
    "",
    "tail -n0 on broken pipe exits 0",
  )
  expectOk(
    await execUtility(session, ["head", "-n0", "/head-small"], { redirects: [unheard] }),
    "",
    "head -n0 on broken pipe exits 0",
  )
}

/**
 * Non-root cwd coverage powered by Waffle's shared wasi-libc cwd routing
 * (`waffle-process.o`). Exercises relative operands with PWD absent and forged.
 */
export async function runNonRootCwdSuite(session: FamilyAcceptanceSession) {
  await session.filesystem.mkdirp("/sub/work")
  await session.filesystem.writeFile("/sub/work/rel.txt", "r1\nr2\nr3\n")
  const cases: readonly { readonly label: string; readonly env: Record<string, string> }[] = [
    { label: "absent PWD", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } },
    { label: "forged PWD", env: { PATH: "/usr/bin:/bin", PWD: "/wrong", LC_ALL: "C" } },
  ]
  for (const { label, env } of cases) {
    expectOk(
      await execUtility(session, ["cat", "rel.txt"], { cwd: "/sub/work", env }),
      "r1\nr2\nr3\n",
      `non-root cat (${label})`,
    )
    expectOk(
      await execUtility(session, ["head", "-n1", "rel.txt"], { cwd: "/sub/work", env }),
      "r1\n",
      `non-root head (${label})`,
    )
    expectOk(
      await execUtility(session, ["tail", "-n1", "rel.txt"], { cwd: "/sub/work", env }),
      "r3\n",
      `non-root tail (${label})`,
    )
    expectOk(
      await execUtility(session, ["seq", "2"], { cwd: "/sub/work", env }),
      "1\n2\n",
      `non-root seq (${label})`,
    )
  }
  expectOk(
    await execUtility(session, ["mkdir", "-p", "-m", "0750", "nested/absent-pwd"], {
      cwd: "/sub/work",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    }),
    "",
    "non-root mkdir -m (absent PWD)",
  )
  assert.equal((await session.filesystem.stat("/sub/work/nested"))?.mode, 0o755)
  assert.equal((await session.filesystem.stat("/sub/work/nested/absent-pwd"))?.mode, 0o750)

  expectOk(
    await execUtility(session, ["mkdir", "-p", "-m", "0500", "nested/forged-pwd"], {
      cwd: "/sub/work",
      env: { PATH: "/usr/bin:/bin", PWD: "/wrong", LC_ALL: "C" },
    }),
    "",
    "non-root mkdir -m (forged PWD)",
  )
  assert.equal((await session.filesystem.stat("/sub/work/nested/forged-pwd"))?.mode, 0o500)
  assert.equal(await session.filesystem.lookup("/wrong"), undefined)

  expectFail(
    await execUtility(session, ["mkdir", "-p", "-m", "4755", "bad-suid/leaf"], {
      cwd: "/sub/work",
      env: { PATH: "/usr/bin:/bin", PWD: "/wrong", LC_ALL: "C" },
    }),
    1,
    "non-root mkdir -p -m 4755 ENOTSUP",
  )
  assert.equal(await session.filesystem.lookup("/sub/work/bad-suid"), undefined)
  assert.equal(await session.filesystem.lookup("/sub/work/bad-suid/leaf"), undefined)
}

async function assertRemoved(runtime: Runtime, name: string) {
  assert.equal(runtime.programs.get(name), undefined)
  assert.equal(await runtime.filesystem.lookup(`/usr/bin/${name}`), undefined)
  assert.equal(await runtime.filesystem.lookup(`/bin/${name}`), undefined)
}

test("upstream cat, mkdir, seq, tail and head pass real Waffle worker qualification", async () => {
  const loaded: string[] = []
  const runtime = createRuntime({
    programs: { onDemand: [utilitiesPackage(loaded)] },
  })
  try {
    await runtime.programs.ready
    assert.deepEqual(loaded, [])
    await withProgramAcceptance(
      {
        runtime,
        packages: [],
        launcher: launcherPackage(),
      },
      async (session) => {
        // The cases make their files and folders there, where only root may by default.
        await session.filesystem.chmod("/", 0o777)
        await testCat(session)
        assert.deepEqual(loaded, ["cat"])
        await testMkdir(session)
        await testSeq(session)
        await testHead(session)
        await testTail(session)
        await testBrokenStdoutPipe(session)
        await runNonRootCwdSuite(session)
      },
    )
    assert.deepEqual(new Set(loaded), new Set(qualifiedNames))
    assert.equal(loaded.length, qualifiedNames.length)
    const handles = runtime.programs.status()
    await Promise.all(handles.map((handle) => handle.remove()))
    for (const name of qualifiedNames) await assertRemoved(runtime, name)
  } finally {
    await runtime.dispose()
  }
  assert.equal(runtime.disposed, true)
}, 90_000)
