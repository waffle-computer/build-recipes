import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  commandRequest,
  expectExecution,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { ownCases, shellCases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

const family = FAMILY.FINDUTILS
const { archiveSha256 } = lock.upstream
const recorded = (start: number, end?: number) => ({
  ...recording,
  cases: recording.cases.slice(start, end),
})

const FOLDER = "/tmp/findutils-bytes"
/** "x", a byte that is no UTF-8, and ".txt". */
const NAME = Uint8Array.of(120, 255, 46, 116, 120, 116)
const FOUND = Uint8Array.from([46, 47, ...NAME, 10])
const encoder = new TextEncoder()

/**
 * A star matches bytes that are no characters, and a question mark matches them only where every byte is a character.
 * With glibc the question mark does in every locale, so Linux has no such recording.
 */
async function matchBytes(session: FamilyAcceptanceSession) {
  const { filesystem } = session
  await filesystem.mkdirp(FOLDER)
  const files = await filesystem.root("/")
  try {
    await filesystem.writeFile(`${FOLDER}/new`, "")
    await files.rename(`${FOLDER}/new`, Uint8Array.from([...encoder.encode(`${FOLDER}/`), ...NAME]))
  } finally {
    await files.close()
  }
  const find = (pattern: string, env = {}) =>
    session.exec(commandRequest(["find", ".", "-name", pattern], FOLDER, env))
  expectExecution(await find("*.txt"), 0, FOUND)
  expectExecution(await find("x?.txt"), 0, "")
  expectExecution(await find("x?.txt", { LC_ALL: "C" }), 0, FOUND)
}

export const findutilsAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(family, ownCases, recorded(0, ownCases.length), archiveSha256),
  {
    ...linuxAcceptance(family, shellCases, recorded(ownCases.length), archiveSha256),
    needs: [FAMILY.BASH, FAMILY.COREUTILS],
  },
  { name: "find matches names that are no UTF-8", family, run: matchBytes },
]
