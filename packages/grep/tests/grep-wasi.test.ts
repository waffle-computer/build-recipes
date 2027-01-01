import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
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
import { grepAcceptanceCases } from "./acceptance.ts"
import { coreCases, realWorldCases, type GrepCase } from "./usage-cases.ts"
import { parityFiles, parityVectors } from "./recursive-cases.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"

const grep = loadStagedProgramPackage({
  name: "grep",
  distDir: new URL("../dist", import.meta.url).pathname,
  programs: artifacts.programs,
})

const decoder = new TextDecoder()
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
  try {
    for (const [relativePath, target] of Object.entries(symlinks))
      await root.symlink(target, `${cwd}/${relativePath}`)
  } finally {
    await root.close()
  }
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

test("GNU grep WASI binary passes core usage cases, real-world flags, EISDIR, symlinks, and /dev/fd/N", async () => {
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
        {
          name: "core grep usage contract",
          family: "grep",
          run: (session) => runCaseBatch(session, coreCases, 0),
        },
        {
          name: "real-world GNU grep options, recursion, symlinks, EISDIR, binary",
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

test("GNU grep WASI preserves recursive text-mode results", async () => {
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

test("GNU grep and PCRE2 answer as on Linux", async () => {
  const runtime = createRuntime()
  try {
    const cases = grepAcceptanceCases.filter(({ needs }) => !needs)
    await runFamilyAcceptance({ runtime, packages: [grep], cases })
  } finally {
    await runtime.dispose()
  }
}, 120_000)

test("a late stdin failure respects quiet and list modes", () => {
  const hit = "hit\n".repeat(10_000)
  const miss = "miss\n".repeat(8_000)
  const vectors = [
    ["-c", hit, 2, "10000\n"],
    ["-q", hit, 0, ""],
    ["-L", hit, 0, ""],
    ["-L", miss, 2, "(standard input)\n"],
  ] as const
  for (const [mode, input, code, output] of vectors) {
    const result = spawnSync(
      "node",
      [
        "--no-warnings=ExperimentalWarning",
        new URL("./read-error.ts", import.meta.url).pathname,
        mode,
        "hit",
      ],
      { input, encoding: "utf8", timeout: 30_000 },
    )
    assert.equal(result.status, code, result.stderr)
    assert.equal(result.stdout, output)
    if (code === 0) assert.equal(result.stderr, "")
    if (code !== 0) assert.match(result.stderr, /grep: \(standard input\): I\/O error/)
  }
}, 130_000)
