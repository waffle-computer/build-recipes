import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import type { Runtime } from "@waffle-os/runtime"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import {
  buildShellTestFixtures,
  COMMON_POSIX_SHELL_CASES,
  createShellTestRuntime,
  makeShellFixturePackage,
  runNativeShellCase,
  runWaffleShellCase,
  SHELL_PROMPT,
  startWafflePtyShell,
  type BuiltShellFixtures,
} from "../../../scripts/shell-wasi-harness.ts"
import { dashPackageRoot, nativeDashBinary } from "../scripts/build-dash.ts"

const dashPackage = loadStagedProgramPackage({
  name: "dash",
  distDir: resolve(dashPackageRoot, "dist"),
  programs: [
    {
      id: "dash",
      path: "/usr/bin/dash",
      aliases: ["/bin/dash", "/bin/sh", "/usr/bin/sh"],
    },
  ],
})

const TEST_TIMEOUT_MS = 60_000
const PTY_TEST_TIMEOUT_MS = 60_000

let fixtures: BuiltShellFixtures
let runtime: Runtime

beforeAll(async () => {
  fixtures = buildShellTestFixtures()
  runtime = createShellTestRuntime()
  await runtime.programs.onDemand(dashPackage, makeShellFixturePackage(fixtures))
  await runtime.filesystem.mkdirp("/tmp")
})

afterAll(async () => {
  await runtime?.dispose()
  fixtures?.cleanup()
})

describe("dash 0.5.12 differential POSIX conformance against native dash", () => {
  for (const [index, entry] of COMMON_POSIX_SHELL_CASES.entries()) {
    test(
      `matches native dash on case ${entry.name}`,
      async () => {
        const expected = runNativeShellCase(nativeDashBinary, fixtures, entry.script)
        const actual = await runWaffleShellCase(
          runtime,
          "/usr/bin/dash",
          entry.script,
          `/work/dash-case-${index}`,
        )
        expect(actual).toEqual(expected)
      },
      TEST_TIMEOUT_MS,
    )
  }

  test(
    "executes cleanly via /bin/dash, /bin/sh, and /usr/bin/sh aliases and exercises live vfork/wait3",
    async () => {
      for (const alias of ["/bin/dash", "/bin/sh", "/usr/bin/sh"]) {
        const res = await runWaffleShellCase(
          runtime,
          alias,
          'fixture vfork-ok; (exit 23) & p1=$!; (exit 24) & p2=$!; wait $p1; r1=$?; wait $p2; r2=$?; echo "$r1:$r2"',
          `/work/dash-alias-${alias.replace(/\W+/g, "-")}`,
        )
        expect(res).toEqual({ exit: 0, stdout: "vfork-ok\n23:24\n", stderr: "" })
      }
    },
    TEST_TIMEOUT_MS,
  )
})

describe("dash 0.5.12 interactive PTY behavior", () => {
  test(
    "handles PS1 prompt, echo, Ctrl-C recovery ($? = 130), and Ctrl-D clean exit 0",
    async () => {
      const pty = startWafflePtyShell(runtime, "/usr/bin/dash", ["-i"], {})
      try {
        let cursor = await pty.waitFor(SHELL_PROMPT, 0)

        await pty.send("echo ready\n")
        cursor = await pty.waitFor("ready", cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        // Ctrl-C during partial input discards line and restores prompt with $? = 130.
        await pty.send("echo discarded")
        cursor = await pty.waitFor("echo discarded", cursor)
        await pty.send("\x03")
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        await pty.send("echo status=$?\n")
        cursor = await pty.waitFor("status=130", cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        // Ctrl-C at idle prompt restores prompt cleanly with $? = 130.
        await pty.send("\x03")
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)
        await pty.send("echo idle=$?\n")
        cursor = await pty.waitFor("idle=130", cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        // Reset last status to 0, then Ctrl-D exits cleanly with status 0.
        await pty.send("true\n")
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)
        await pty.send("\x04")
        const exitCode = await pty.waitForExit()
        expect(exitCode).toBe(0)
      } finally {
        await pty.close()
      }
    },
    PTY_TEST_TIMEOUT_MS,
  )
})
