import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { constants as osConstants } from "node:os"
import { resolve } from "node:path"
import type { Runtime } from "@waffle-os/runtime"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { BASH_PROGRAM_ID, FAMILY } from "../../../tools/release-schema.ts"
import {
  BASH_SPECIFIC_SHELL_CASES,
  BASH_TERMCAP,
  buildShellTestFixtures,
  COMMON_POSIX_SHELL_CASES,
  countLineRedrawWrites,
  countPromptWrites,
  createShellTestRuntime,
  EXIT_KIND,
  FIXTURE_BUILD_TIMEOUT_MS,
  makeShellFixturePackage,
  runNativeShellCase,
  runWaffleShellCase,
  SHELL_PROMPT,
  startWafflePtyShell,
  type BuiltShellFixtures,
} from "../../../scripts/shell-wasi-harness.ts"
import { bashPackageRoot, nativeBashBinary } from "../scripts/build-bash.ts"

const bashPackage = loadStagedProgramPackage({
  name: FAMILY.BASH,
  distDir: resolve(bashPackageRoot, "dist"),
  programs: [
    {
      id: BASH_PROGRAM_ID,
      path: "/usr/bin/bash",
      aliases: ["/bin/bash"],
    },
  ],
})

const ALL_BASH_CASES = COMMON_POSIX_SHELL_CASES.concat(BASH_SPECIFIC_SHELL_CASES)
const TEST_TIMEOUT_MS = 60_000
const PTY_TEST_TIMEOUT_MS = 90_000
const EARLY_STOP_REPEATS = 5
const LONG_PIPELINE_STAGES = 12

let fixtures: BuiltShellFixtures
let runtime: Runtime

beforeAll(async () => {
  fixtures = buildShellTestFixtures()
  runtime = createShellTestRuntime()
  await runtime.programs.onDemand(bashPackage, makeShellFixturePackage(fixtures))
  await runtime.filesystem.mkdirp("/tmp")
}, FIXTURE_BUILD_TIMEOUT_MS)

afterAll(async () => {
  await runtime?.dispose()
  fixtures?.cleanup()
})

describe("GNU Bash 5.3 differential conformance against native bash", () => {
  for (const [index, entry] of ALL_BASH_CASES.entries()) {
    test(
      `matches native bash on case ${entry.name}`,
      async () => {
        const expected = runNativeShellCase(nativeBashBinary, fixtures, entry.script)
        const actual = await runWaffleShellCase(
          runtime,
          "/usr/bin/bash",
          entry.script,
          `/work/bash-case-${index}`,
        )
        expect(actual).toEqual(expected)
      },
      TEST_TIMEOUT_MS,
    )
  }

  test(
    "executes cleanly via /bin/bash alias and reads 3-argument main envp",
    async () => {
      const res = await runWaffleShellCase(
        runtime,
        "/bin/bash",
        'printf "%s:%s\\n" "$BASH_VERSION" "$PROBE"',
        "/work/bash-alias",
        { PROBE: "world" },
      )
      expect(res.exit).toEqual({ kind: EXIT_KIND.EXITED, code: 0 })
      expect(res.stderr).toBe("")
      expect(res.stdout).toMatch(/^5\.3\.0\(1\)-release:world\n$/)
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "distinguishes untrapped SIGTERM termination from normal exit 143",
    async () => {
      const signaledExpected = runNativeShellCase(nativeBashBinary, fixtures, "kill -TERM $$")
      const signaledActual = await runWaffleShellCase(
        runtime,
        "/usr/bin/bash",
        "kill -TERM $$",
        "/work/bash-untrapped-sigterm",
      )
      expect(signaledActual).toEqual(signaledExpected)
      expect(signaledActual.exit).toEqual({
        kind: EXIT_KIND.SIGNALED,
        signal: osConstants.signals.SIGTERM,
        name: "SIGTERM",
      })

      const exitedExpected = runNativeShellCase(nativeBashBinary, fixtures, "exit 143")
      const exitedActual = await runWaffleShellCase(
        runtime,
        "/usr/bin/bash",
        "exit 143",
        "/work/bash-exit-143",
      )
      expect(exitedActual).toEqual(exitedExpected)
      expect(exitedActual.exit).toEqual({ kind: EXIT_KIND.EXITED, code: 143 })
      expect(signaledActual.exit).not.toEqual(exitedActual.exit)
    },
    TEST_TIMEOUT_MS,
  )
})

describe("GNU Bash 5.3 interactive PTY, Readline, TERMCAP, and job control", () => {
  test(
    "supports Readline editing (DEL, Left, Ctrl-A, Ctrl-K), TERMCAP bracketed paste, Ctrl-C, and Ctrl-D",
    async () => {
      const pty = startWafflePtyShell(runtime, "/usr/bin/bash", ["--norc", "--noprofile", "-i"], {
        TERMCAP: BASH_TERMCAP,
      })
      try {
        let cursor = await pty.waitFor(SHELL_PROMPT, 0)
        // With TERMCAP supplied, Readline emits bracketed-paste enable sequence.
        expect(pty.output()).toContain("\x1b[?2004h")

        await pty.send("bind -v | grep -F enable-bracketed-paste || bind -v\n")
        cursor = await pty.waitFor("enable-bracketed-paste on", cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        // DEL edits "worlX" -> "worl" + "d".
        await pty.send("echo worlX\x7fd\n")
        cursor = await pty.waitFor("world", cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        // Left arrow inserts "bc" before "d" -> "abcd".
        await pty.send("echo ad\x1b[Dbc\n")
        cursor = await pty.waitFor("abcd", cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        // Ctrl-A + Ctrl-K clears "echo wrong" and executes "echo edited".
        await pty.send("echo wrong\x01\x0becho edited\n")
        cursor = await pty.waitFor("edited", cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        // Ctrl-C discards partial line and reports status 130.
        await pty.send("echo canceled")
        cursor = await pty.waitFor("echo canceled", cursor)
        await pty.send("\x03")
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)
        await pty.send("echo status=$?\n")
        cursor = await pty.waitFor("status=130", cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        // Reset status to 0 and exit cleanly with Ctrl-D.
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

  // A terminal that draws between the writes of one redraw shows the cursor jumping along the line.
  test(
    "draws the prompt after Enter, and the whole line on Ctrl-L, in one terminal write",
    async () => {
      const pty = startWafflePtyShell(runtime, "/usr/bin/bash", ["--norc", "--noprofile", "-i"], {
        TERMCAP: BASH_TERMCAP,
      })
      try {
        expect(await countPromptWrites(pty)).toEqual([1, 1, 1, 1, 1])
        expect(await countLineRedrawWrites(pty)).toEqual([1, 1, 1, 1, 1])
      } finally {
        await pty.close()
      }
    },
    PTY_TEST_TIMEOUT_MS,
  )

  test(
    "supports set -m monitor mode, Ctrl-Z suspend, jobs, fg resume, and Ctrl-C interrupt",
    async () => {
      const pty = startWafflePtyShell(runtime, "/usr/bin/bash", ["--norc", "--noprofile", "-i"], {
        TERMCAP: BASH_TERMCAP,
      })
      try {
        let cursor = await pty.waitFor(SHELL_PROMPT, 0)

        await pty.send("set -m; echo flags=$- \n")
        cursor = await pty.waitFor(/flags=.*m/, cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        // Foreground reader suspended with Ctrl-Z, inspected with jobs, resumed with fg, then interrupted with Ctrl-C.
        await pty.send("bash -c 'printf \"RDY%s\\n\" OK; read line; echo got=$line; read line'\n")
        cursor = await pty.waitFor("RDYOK", cursor)
        await pty.send("\x1a")
        cursor = await pty.waitFor("Stopped", cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        await pty.send("jobs\n")
        cursor = await pty.waitFor("Stopped", cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        await pty.send("fg\n")
        // `fg` prints the command before it hands over the terminal, so an answer from the job is
        // what shows that Ctrl-C will reach it.
        cursor = await pty.waitFor("bash -c", cursor)
        await pty.send("resumed\n")
        cursor = await pty.waitFor("got=resumed", cursor)
        await pty.send("\x03")
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        await pty.send("echo after=$?\n")
        cursor = await pty.waitFor("after=130", cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)

        await pty.send("exit 0\n")
        const exitStatus = await pty.waitForExit()
        expect(exitStatus).toEqual({ kind: EXIT_KIND.EXITED, code: 0 })
      } finally {
        await pty.close()
      }
    },
    PTY_TEST_TIMEOUT_MS,
  )

  // Without PGRP_PIPE the first process runs before bash has made the others. Ctrl-Z misses those,
  // and bash waits for a job that is only half stopped.
  test(
    "stops a whole pipeline when Ctrl-Z comes with its first output, and resumes it with fg",
    async () => {
      const pty = startWafflePtyShell(runtime, "/usr/bin/bash", ["--norc", "--noprofile", "-i"], {
        TERMCAP: BASH_TERMCAP,
      })
      try {
        let cursor = await pty.waitFor(SHELL_PROMPT, 0)
        for (let repeat = 0; repeat < EARLY_STOP_REPEATS; repeat += 1) {
          await pty.send("(echo RDY$((1)) >&2; read line; echo got=$line) | cat | cat | cat\n")
          cursor = await pty.waitFor("RDY1", cursor)
          await pty.send("\x1a")
          cursor = await pty.waitFor(/\[1\]\+ +Stopped/, cursor)
          cursor = await pty.waitFor(SHELL_PROMPT, cursor)
          await pty.send("fg\n")
          cursor = await pty.waitFor("| cat | cat | cat", cursor)
          await pty.send("resumed\n")
          cursor = await pty.waitFor("got=resumed", cursor)
          cursor = await pty.waitFor(SHELL_PROMPT, cursor)
        }
      } finally {
        await pty.close()
      }
    },
    PTY_TEST_TIMEOUT_MS,
  )

  test(
    "runs long pipelines and nested jobs to their end in monitor mode",
    async () => {
      const pty = startWafflePtyShell(runtime, "/usr/bin/bash", ["--norc", "--noprofile", "-i"], {
        TERMCAP: BASH_TERMCAP,
      })
      const stages = " | (read x; echo $((x + 1)))".repeat(LONG_PIPELINE_STAGES)
      try {
        let cursor = await pty.waitFor(SHELL_PROMPT, 0)
        await pty.send(`echo 0${stages}; echo end=$?\n`)
        cursor = await pty.waitFor(`${LONG_PIPELINE_STAGES}\r\nend=0`, cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)
        // The shell inside is not the first process, so nothing holds it back: it can start a
        // pipeline of its own while the outer one is still being made.
        await pty.send("echo in | (set -m; cat | cat) | cat; echo sub=$(echo a | cat)\n")
        cursor = await pty.waitFor("in\r\nsub=a", cursor)
        cursor = await pty.waitFor(SHELL_PROMPT, cursor)
      } finally {
        await pty.close()
      }
    },
    PTY_TEST_TIMEOUT_MS,
  )
})
