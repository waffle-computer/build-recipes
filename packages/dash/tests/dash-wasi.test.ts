import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { constants as osConstants } from "node:os"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import { defineProgramPackage } from "@waffle-os/runtime/programs"
import { compileTestGuest } from "../../../tools/acceptance/test-guest.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { DASH_PROGRAM_ID, FAMILY } from "../../../tools/release-schema.ts"
import {
  buildShellTestFixtures,
  COMMON_POSIX_SHELL_CASES,
  countPromptWrites,
  EXIT_KIND,
  FIXTURE_BUILD_TIMEOUT_MS,
  makeShellFixturePackage,
  runNativeShellCase,
  runWaffleShellCase,
  SHELL_PROMPT,
  startWafflePtyShell,
  waffleExitStatus,
  type BuiltShellFixtures,
} from "../../../scripts/shell-wasi-harness.ts"
import { dashPackageRoot, nativeDashBinary } from "../scripts/build-dash.ts"

const dashPackage = loadStagedProgramPackage({
  name: FAMILY.DASH,
  distDir: resolve(dashPackageRoot, "dist"),
  programs: [
    {
      id: DASH_PROGRAM_ID,
      path: "/usr/bin/dash",
      aliases: ["/bin/dash", "/bin/sh", "/usr/bin/sh"],
    },
  ],
})

/** Every name in dash's builtins.def.in that dash 0.5.12 builds without line editing. */
const BUILTINS =
  ". : [ alias bg break cd chdir command continue echo eval exec exit export false fg getopts hash " +
  "jobs kill local printf pwd read readonly return set shift test times trap true type ulimit umask " +
  "unalias unset wait"

const TEST_TIMEOUT_MS = 60_000
const PTY_TEST_TIMEOUT_MS = 60_000

let fixtures: BuiltShellFixtures
let runtime: Runtime

beforeAll(async () => {
  fixtures = buildShellTestFixtures()
  runtime = createRuntime()
  await runtime.programs.onDemand(dashPackage, makeShellFixturePackage(fixtures))
  await runtime.filesystem.mkdirp("/tmp")
}, FIXTURE_BUILD_TIMEOUT_MS)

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
    "comes back from every builtin with native dash's status",
    async () => {
      const script = `for name in ${BUILTINS}; do ("$name" >/dev/null 2>&1; exit $?) </dev/null; echo "$name $?"; done`
      const expected = runNativeShellCase(nativeDashBinary, fixtures, script)
      const actual = await runWaffleShellCase(runtime, "/usr/bin/dash", script, "/work/builtins")
      expect(actual).toEqual(expected)
      expect(actual.stdout).toContain("times 0\n")
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "times prints four times and the shell goes on",
    async () => {
      const script = "times; echo $?"
      const actual = await runWaffleShellCase(runtime, "/usr/bin/dash", script, "/work/times")
      expect(actual.stderr).toBe("")
      const time = String.raw`\d+m\d+\.\d+s`
      expect(actual.stdout).toMatch(new RegExp(`^${time} ${time}\n${time} ${time}\n0\n$`))
    },
    TEST_TIMEOUT_MS,
  )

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
        expect(res).toEqual({
          exit: { kind: EXIT_KIND.EXITED, code: 0 },
          stdout: "vfork-ok\n23:24\n",
          stderr: "",
        })
      }
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "distinguishes untrapped SIGTERM termination from normal exit 143",
    async () => {
      const signaledExpected = runNativeShellCase(nativeDashBinary, fixtures, "kill -TERM $$")
      const signaledActual = await runWaffleShellCase(
        runtime,
        "/usr/bin/dash",
        "kill -TERM $$",
        "/work/dash-untrapped-sigterm",
      )
      expect(signaledActual).toEqual(signaledExpected)
      expect(signaledActual.exit).toEqual({
        kind: EXIT_KIND.SIGNALED,
        signal: osConstants.signals.SIGTERM,
        name: "SIGTERM",
      })

      const exitedExpected = runNativeShellCase(nativeDashBinary, fixtures, "exit 143")
      const exitedActual = await runWaffleShellCase(
        runtime,
        "/usr/bin/dash",
        "exit 143",
        "/work/dash-exit-143",
      )
      expect(exitedActual).toEqual(exitedExpected)
      expect(exitedActual.exit).toEqual({ kind: EXIT_KIND.EXITED, code: 143 })
      expect(signaledActual.exit).not.toEqual(exitedActual.exit)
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
        const exitStatus = await pty.waitForExit()
        expect(exitStatus).toEqual({ kind: EXIT_KIND.EXITED, code: 0 })
      } finally {
        await pty.close()
      }
    },
    PTY_TEST_TIMEOUT_MS,
  )

  test(
    "draws the prompt after Enter in one terminal write",
    async () => {
      const pty = startWafflePtyShell(runtime, "/usr/bin/dash", ["-i"], {})
      try {
        expect(await countPromptWrites(pty)).toEqual([1, 1, 1, 1, 1])
      } finally {
        await pty.close()
      }
    },
    PTY_TEST_TIMEOUT_MS,
  )
})

// Programs built with an older wasi-libc keep running on newer runtimes, so a longer signal record
// overwrites the stack of whatever a handler interrupted. In dash that could lose a pipeline's output.
test(
  "the runtime's signal record fits the 24 bytes that older programs reserve",
  async () => {
    const name = "signal-record-guest"
    const wasm = resolve(fixtures.root, `${name}.wasm`)
    compileTestGuest(resolve(import.meta.dirname, `${name}.c`), wasm)
    const path = `/bin/${name}`
    await runtime.programs.onDemand(
      defineProgramPackage({ name, programs: [{ path, wasm: pathToFileURL(wasm) }] }),
    )
    const result = await runtime.run(path, [])
    const text = new TextDecoder()
    expect(text.decode(result.stderr.bytes)).toBe("")
    expect(text.decode(result.stdout.bytes)).toBe(
      "handler: signal 10, 0 words overwritten\nsigtimedwait: signal 12, 0 words overwritten\n",
    )
    expect(waffleExitStatus(result.exit)).toEqual({ kind: EXIT_KIND.EXITED, code: 0 })
  },
  TEST_TIMEOUT_MS,
)
