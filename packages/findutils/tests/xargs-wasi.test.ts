import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import type { ProgramPackage } from "@waffle-os/runtime/programs"
import {
  RedirectKind,
  Signal,
  type LaunchRequest,
  type Redirect,
} from "../../../tools/acceptance/launch.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import {
  runFamilyAcceptance,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
  type Execution,
} from "../../../tools/acceptance/session.ts"
import {
  runtimeBuildInputs,
  verifyWasiGuest,
  wasiBuildConfiguration,
} from "@waffle-os/runtime/tooling"

const root = resolve(import.meta.dirname, "../../..")
const packageRoot = resolve(root, "packages/findutils")
const decoder = new TextDecoder()
const encoder = new TextEncoder()
const environment = {
  PATH: "/test:/usr/bin",
  PWD: "/deliberately-wrong",
  XARGS_TEST_ENV: "space ' quote \" =",
}

function launch(
  args: string[],
  input: string,
  env: Record<string, string> = environment,
  redirects: readonly Redirect[] = [],
): LaunchRequest {
  return {
    executable: "/usr/bin/xargs",
    argv: ["xargs"].concat(args),
    cwd: "/work",
    env,
    stdin: input,
    redirects,
  }
}

function execute(
  session: FamilyAcceptanceSession,
  args: string[],
  input = "",
  env: Record<string, string> = environment,
) {
  return session.exec(launch(args, input, env))
}

/** A child gets exactly the environment of xargs. */
async function sameEnvironment(session: FamilyAcceptanceSession, env: Record<string, string>) {
  const result = await execute(session, ["child", "environment"], "x", env)
  assert.equal(result.exit.status, 0, decoder.decode(result.stderr))
  const actual = decoder.decode(result.stdout).trimEnd().split("\n")
  const expected = Object.entries(env).map(([name, value]) => `${name}=${value}`)
  actual.sort()
  expected.sort()
  assert.deepEqual(actual, expected)
}

function expect(result: Execution, status: number, output: string) {
  assert.equal(result.exit.kind, "exited", JSON.stringify(result.exit))
  assert.equal(result.exit.code, status)
  assert.equal(decoder.decode(result.stdout), output)
  assert.equal(
    result.stderr.length === 0,
    status === 0 || status === 123,
    decoder.decode(result.stderr),
  )
}

async function argvCases(session: FamilyAcceptanceSession) {
  await session.filesystem.mkdirp("/work")
  const cases: Array<{ args: string[]; input: string; output: string }> = [
    {
      args: ["child", "dump", "fixed space", "'literal'"],
      input: "'two words' a\\ b \"c d\"\n",
      output: "CALL\0fixed space\0'literal'\0two words\0a b\0c d\0",
    },
    {
      args: ["-0", "-n2", "child", "dump"],
      input: "a b\0'quoted'\0c\\d\0\0",
      output: "CALL\0a b\0'quoted'\0CALL\0c\\d\0\0",
    },
    { args: ["-s15", "child", "dump"], input: "a b c", output: "CALL\0a\0b\0CALL\0c\0" },
    { args: ["-n1", "child", "dump"], input: "a b c\n", output: "CALL\0a\0CALL\0b\0CALL\0c\0" },
    { args: ["-L1", "child", "dump"], input: "a b\nc d\n", output: "CALL\0a\0b\0CALL\0c\0d\0" },
    { args: ["-d:", "-n2", "child", "dump"], input: "a b:c:d", output: "CALL\0a b\0c\0CALL\0d\0" },
    { args: ["./child", "dump"], input: "x\n", output: "CALL\0x\0" },
    { args: ["/test/child", "dump"], input: "x\n", output: "CALL\0x\0" },
    { args: ["child", "dump"], input: "", output: "CALL\0" },
    { args: ["-r", "child", "dump"], input: " \t\n", output: "" },
    { args: ["-r", "missing"], input: "", output: "" },
    { args: ["child", "stdin"], input: "ignored\n", output: "" },
    { args: [], input: "one two\nthree\n", output: "one two three\n" },
  ]
  for (const item of cases) expect(await execute(session, item.args, item.input), 0, item.output)
  const context = await execute(session, ["child", "context"], "x")
  expect(context, 0, `/work\n${environment.XARGS_TEST_ENV}\n`)
  await sameEnvironment(session, environment)
  const absentPwdEnv = {
    PATH: environment.PATH,
    XARGS_TEST_ENV: environment.XARGS_TEST_ENV,
  }
  const absentPwdContext = await execute(session, ["./child", "context"], "x", absentPwdEnv)
  expect(absentPwdContext, 0, `/work\n${environment.XARGS_TEST_ENV}\n`)
  await sameEnvironment(session, absentPwdEnv)
}

function expectedChildStatus(status: number): number {
  if (status === 0) return 0
  if (status === 255) return 124
  return 123
}

async function outcomes(session: FamilyAcceptanceSession) {
  for (const status of [0, 1, 7, 126, 127, 255]) {
    const result = await execute(session, ["child", "status", String(status)], "x")
    expect(result, expectedChildStatus(status), "")
  }
  expect(await execute(session, ["-n1", "child", "sequence"], "1 0"), 123, "1\n0\n")
  expect(await execute(session, ["-n1", "child", "sequence"], "255 0"), 124, "255\n")
  expect(await execute(session, ["child", "signal", "15"], "x"), 125, "")
  await session.filesystem.writeFile("/work/plain", "not executable")
  for (const program of ["missing", "echo", "/test/missing"])
    expect(await execute(session, [program], "x"), 127, "")
  for (const program of ["/work/plain", "/work", "/test/broken"])
    expect(await execute(session, [program], "x"), 126, "")
  for (const args of [
    ["-P1", "child", "dump"],
    ["-P2", "child", "dump"],
    ["-P0", "child", "dump"],
    ["--max-procs=1", "child", "dump"],
    ["-I{}", "child", "dump", "{}"],
    ["--replace", "child", "dump", "{}"],
  ])
    // A child that started would have written.
    expect(await execute(session, args), 1, "")
}

async function descriptors(session: FamilyAcceptanceSession) {
  await session.filesystem.writeFile("/work/input", "ignored\n")
  expect(
    await execute(session, ["-a", "input", "child", "stdin"], "child stdin\n"),
    0,
    "child stdin\n",
  )
  await session.filesystem.writeFile("/work/seven", "sparse descriptor\n")
  const seven: Redirect = { kind: RedirectKind.PIPE, fd: 7, path: "/work/seven" }
  const result = await session.exec(launch(["child", "fd7"], "ignored\n", environment, [seven]))
  expect(result, 0, "sparse descriptor\n")
}

/** The interrupt reaches both programs. A command that stayed would keep the session's exit waiting. */
async function cancellation(session: FamilyAcceptanceSession) {
  const running = session.spawn(launch(["child", "spin"], "x"))
  await running.waitForOutput("READY\n")
  await running.signal(Signal.SIGINT)
  const exit = await running.exit
  assert.equal(exit.kind, "signaled", JSON.stringify(exit))
  assert.equal(exit.status, 130, JSON.stringify(exit))
}

const cases: readonly FamilyAcceptanceCase[] = [
  {
    name: "explicit argv, grouping, empty input and runtime cwd/environment",
    family: "findutils",
    run: argvCases,
  },
  { name: "GNU child outcomes and honest executable lookup", family: "findutils", run: outcomes },
  {
    name: "argument-file stdin and sparse inherited descriptors",
    family: "findutils",
    run: descriptors,
  },
  {
    name: "an interrupt from the terminal ends xargs and its command",
    family: "findutils",
    run: cancellation,
  },
]

test("actual xargs WASI executes through the singular generic runtime and retires children", async () => {
  const scratch = mkdtempSync(resolve(root, ".build/xargs-process-"))
  const runtime = createRuntime()
  try {
    const config = wasiBuildConfiguration(
      { root, waffle: runtimeBuildInputs().root },
      { profile: true },
    )
    const fixture = resolve(scratch, "child.wasm")
    execFileSync(
      config.linker,
      [
        "--target=wasm32-wasip1",
        `--sysroot=${config.sysroot}`,
        "-Wl,--max-memory=268435456",
        resolve(packageRoot, "tests/fixtures/xargs-child.c"),
        "-o",
        fixture,
      ].concat(config.cFlags, config.cLinkFlags),
    )
    verifyWasiGuest(fixture, { profile: "shared" })
    const xargs = readFileSync(resolve(root, ".build/findutils/wasm32-wasip1/release/xargs.wasm"))
    const child = readFileSync(fixture)
    const findutils: ProgramPackage = {
      name: "xargs-controlled-tests",
      programs: [
        { path: "/usr/bin/xargs", source: async () => xargs },
        { path: "/test/child", aliases: ["/work/child"], source: async () => child },
        { path: "/test/broken", source: async () => encoder.encode("invalid Wasm") },
      ],
    }
    const completed = await runFamilyAcceptance({
      runtime,
      packages: [findutils],
      launcher: launcherPackage(),
      cases,
    })
    assert.equal(completed.length, cases.length)
  } finally {
    await runtime.dispose()
    rmSync(scratch, { recursive: true, force: true })
  }
  assert.equal(runtime.disposed, true)
}, 90_000)
