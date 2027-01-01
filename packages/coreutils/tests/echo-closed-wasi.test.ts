import assert from "node:assert/strict"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { closed } from "../../../tools/acceptance/launch.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import { commandRequest, withProgramAcceptance } from "../../../tools/acceptance/session.ts"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"

const STDOUT = 1

const CASES: readonly (readonly [args: readonly string[], status: number])[] = [
  [[], 1],
  [["-n"], 0],
  [["-n", ""], 0],
  [["-n", "x"], 1],
  [["-e", "\\c"], 0],
  [["-e", "prefix\\c"], 1],
]

test("echo fails on a closed stdout only when it has something to write", async () => {
  const runtime = createRuntime()
  const packages = [loadCoreutilsPrograms({ only: ["echo"] })]
  try {
    await withProgramAcceptance(
      { runtime, packages, launcher: launcherPackage() },
      async (session) => {
        for (const [args, status] of CASES) {
          const request = commandRequest(["echo"].concat(args))
          const result = await session.exec({ ...request, redirects: closed(STDOUT) })
          const label = JSON.stringify(args)
          assert.equal(result.exit.status, status, label)
          assert.equal(result.stdout.length, 0, label)
          assert.equal(result.stderr.length === 0, status === 0, label)
        }
      },
    )
  } finally {
    await runtime.dispose()
  }
}, 60_000)
