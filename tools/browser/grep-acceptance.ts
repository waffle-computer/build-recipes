import sources from "../../packages/grep/sources.lock.json" with { type: "json" }
import { cases, NAME_LINES, NAME_PATTERN } from "../../packages/grep/tests/linux-cases.ts"
import recording from "../../packages/grep/tests/linux-recording.json" with { type: "json" }
import { linuxAcceptance, type LinuxRecording } from "../acceptance/linux-cases.ts"
import {
  commandRequest,
  expectExecution,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../acceptance/session.ts"
import { FAMILY } from "../release-schema.ts"

const FOLDER = "/accept-grep-names"
const SHELLS = ["bash", "dash"] as const
const NAMED_ANSWERS = {
  egrep: NAME_LINES,
  fgrep: `${NAME_PATTERN}\n`,
} as const

/** A name alone and with each path, started by the shell, `env`, `xargs` and `find`. */
function startsOf(name: string): string[] {
  return [name, `/bin/${name}`, `/usr/bin/${name}`].flatMap((command) => {
    const search = `${command} '${NAME_PATTERN}'`
    return [
      `${search} lines`,
      `env ${search} lines`,
      `echo lines | xargs ${search}`,
      `find lines -exec ${search} {} ';'`,
      `find lines -exec ${search} {} +`,
    ]
  })
}

async function runNames(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp(FOLDER)
  await session.filesystem.writeFile(`${FOLDER}/lines`, NAME_LINES)
  for (const shell of SHELLS) {
    for (const [name, answer] of Object.entries(NAMED_ANSWERS)) {
      const starts = startsOf(name)
      const request = commandRequest([shell, "-ec", starts.join("\n")], FOLDER, { LC_ALL: "C" })
      expectExecution(await session.exec(request), 0, answer.repeat(starts.length))
    }
  }
}

/** TypeScript gives every recorded folder the file names of all of them, as names that may be absent. */
const recorded = recording as unknown as LinuxRecording

/** The names are decided in `grep.c`, so its hash stands for the source, which has no archive. */
export const grepLinuxCases = linuxAcceptance(
  FAMILY.GREP,
  cases,
  recorded,
  sources.upstream.files["grep.c"].sha256,
)

export const grepAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  grepLinuxCases,
  {
    name: "egrep and fgrep keep their names below bash, dash, env, xargs and find",
    family: FAMILY.GREP,
    needs: [FAMILY.BASH, FAMILY.COREUTILS, FAMILY.DASH, FAMILY.FINDUTILS],
    run: runNames,
  },
]
