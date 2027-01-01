import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import {
  commandRequest,
  expectExecution,
  withProgramAcceptance,
} from "../../../tools/acceptance/session.ts"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"

const CASES: readonly (readonly [args: readonly string[], output: string | Uint8Array])[] = [
  [[], "\n"],
  [["one", "two words", ""], "one two words \n"],
  [["-n", "X"], "X"],
  [["-e", "a\\nb\\tend"], "a\nb\tend\n"],
  [["-e", "\\0\\001\\0177\\0377\\x00\\x41\\xFF"], Uint8Array.of(0, 1, 127, 255, 0, 65, 255, 10)],
  [["-e", "before\\cafter", "ignored"], "before"],
  [["-e", "-E", "a\\nb"], "a\\nb\n"],
  [["--", "X"], "-- X\n"],
  [["שלום", "🌍", "é"], "שלום 🌍 é\n"],
]

test("echo writes its arguments with their flags and escapes", async () => {
  const runtime = createRuntime()
  const packages = [loadCoreutilsPrograms({ only: ["echo"] })]
  try {
    await withProgramAcceptance({ runtime, packages }, async (session) => {
      for (const [args, output] of CASES) {
        expectExecution(await session.exec(commandRequest(["echo"].concat(args))), 0, output)
      }
    })
  } finally {
    await runtime.dispose()
  }
}, 60_000)
