import { Signal } from "../../../tools/acceptance/launch.ts"
import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectExecution,
  openInput,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }
import { cases as shellCases } from "./shell-cases.ts"
import shellRecording from "./shell-recording.json" with { type: "json" }

const family = FAMILY.MAKE
const needs = [FAMILY.DASH]
const source = lock.upstream.archiveSha256
const jobserverStyles = ["fifo", "pipe"] as const

function recursiveBuild(style: (typeof jobserverStyles)[number]): FamilyAcceptanceCase {
  return {
    name: `recursive make joins the ${style} jobserver`,
    family,
    needs,
    async run(session) {
      const folder = `/tmp/make-${style}`
      const { filesystem } = session
      await filesystem.mkdirp(folder)
      await filesystem.writeFile(`${folder}/Makefile`, "all:\n\t@$(MAKE) -f child.mk\n")
      await filesystem.writeFile(
        `${folder}/child.mk`,
        `all: a b c
a b c:
\t@printf '%s:%s:%s\\n' '$@' '$(MAKELEVEL)' '$(filter -j%,$(MAKEFLAGS))' > $@
`,
      )
      const request = commandRequest(
        [family, "--no-print-directory", "-j2", `--jobserver-style=${style}`],
        folder,
      )
      expectExecution(await session.exec(request), 0, "")
      for (const name of ["a", "b", "c"]) {
        const result = await filesystem.readText(`${folder}/${name}`)
        assert(result === `${name}:1:-j2\n`, `submake wrote ${result}`)
      }
    },
  }
}

// The command joins its descendants. A shell left blocked on read prevents completion.
async function interrupt(session: FamilyAcceptanceSession, signal: number) {
  const folder = `/tmp/make-signal-${signal}`
  const { filesystem } = session
  await filesystem.mkdirp(folder)
  await filesystem.writeFile(
    `${folder}/Makefile`,
    "out:\n\t@echo partial > $@; echo ready; read line\n",
  )
  const input = openInput()
  const running = session.spawn({ ...commandRequest([family], folder), stdin: input.stdin })
  try {
    await running.waitForOutput("ready\n")
    assert((await filesystem.readText(`${folder}/out`)) === "partial\n", "Recipe did not start")
    await running.signal(signal)
    const exit = await running.exit
    assert(exit.kind === "signaled" && exit.code === signal, JSON.stringify(exit))
    assert(!(await filesystem.stat(`${folder}/out`)), "Interrupted target survived")
  } finally {
    await input.close().catch(() => undefined)
  }
}

export const makeAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(family, cases, recording, source),
  { ...linuxAcceptance(family, shellCases, shellRecording, source), needs },
  ...jobserverStyles.map(recursiveBuild),
  {
    name: "make and its shell stop on SIGINT and SIGTERM and delete unfinished targets",
    family,
    needs,
    async run(session) {
      await interrupt(session, Signal.SIGINT)
      await interrupt(session, Signal.SIGTERM)
    },
  },
]
