import {
  commandRequest,
  expectExecution,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../acceptance/session.ts"
import { FAMILY } from "../release-schema.ts"

const FOLDER = "/accept-everyday"

/** A script for bash and what it prints. Every one starts in the same folder. */
type ScriptCase = readonly [script: string, stdout: string]

/** Linux prints the same. */
export const everydayScripts: readonly ScriptCase[] = [
  ["echo hello | tee copy.txt; cat copy.txt", "hello\nhello\n"],
  [
    "echo more | tee -a copy.txt 'a b.txt' >/dev/null; cat copy.txt 'a b.txt'",
    "hello\nmore\nmore\n",
  ],
  // The first ends by SIGPIPE, and so does what feeds it.
  ['seq 1 100000 | tee big.txt | head -n 1; echo "${PIPESTATUS[@]}"', "1\n141 141 0\n"],
  [
    'seq 1 100000 | tee -p whole.txt | head -n 1; echo "${PIPESTATUS[@]}"; tail -n 1 whole.txt',
    "1\n0 0 0\n100000\n",
  ],
  [
    "(umask 222; echo keep >fixed); echo new | tee fixed 2>/dev/null; echo $?; cat fixed",
    "new\n1\nkeep\n",
  ],
]

async function runScripts(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp(FOLDER)
  for (const [script, stdout] of everydayScripts) {
    const request = commandRequest(["bash", "-c", script], FOLDER, { LC_ALL: "C" })
    const result = await session.exec(request)
    try {
      expectExecution(result, 0, stdout)
    } catch (cause) {
      throw new Error(script, { cause })
    }
  }
}

export const coreutilsAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  {
    name: "bash pipes, links and odd names through the everyday coreutils",
    family: FAMILY.COREUTILS,
    needs: [FAMILY.BASH],
    run: runScripts,
  },
]
