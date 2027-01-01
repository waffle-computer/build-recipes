import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  commandRequest,
  expectExecution,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }
import { cases as shellCases } from "./shell-cases.ts"
import shellRecording from "./shell-recording.json" with { type: "json" }

const source = lock.upstream.grep.archiveSha256

// glibc prefixes errors with argv[0]. Gnulib uses getprogname(), which omits the directory.
const diagnostics = [
  [["b", "blob"], 0, "blob: binary file matches"],
  [["hit", "missing"], 2, "missing: No such file or directory"],
  [["-q", "hit", "missing", "log"], 0, "missing: No such file or directory"],
  [["hit", "dir"], 2, "dir: Is a directory"],
  [["-E", "[", "log"], 2, "Invalid regular expression"],
  [["-P", "(", "log"], 2, "missing closing parenthesis"],
  [["-E", "-F", "hit", "log"], 2, "conflicting matchers specified"],
] as const

async function checkDiagnostics(session: FamilyAcceptanceSession) {
  const folder = "/tmp/grep-diagnostics"
  await session.filesystem.mkdirp(folder + "/dir")
  await session.filesystem.writeFile(folder + "/blob", "a\0b\n")
  await session.filesystem.writeFile(folder + "/log", "hit\n")
  for (const [args, status, message] of diagnostics) {
    const result = await session.exec(
      commandRequest([FAMILY.GREP, ...args], folder, { LC_ALL: "C" }),
    )
    expectExecution(result, status, "", `grep: ${message}\n`)
  }
}

export const grepAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(FAMILY.GREP, cases, recording, source),
  {
    ...linuxAcceptance(FAMILY.GREP, shellCases, shellRecording, source),
    needs: [FAMILY.DASH],
  },
  {
    family: FAMILY.GREP,
    name: "GNU diagnostics and binary match notices",
    run: checkDiagnostics,
  },
]
