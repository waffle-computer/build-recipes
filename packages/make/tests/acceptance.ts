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
import { cases as outputSyncCases } from "./output-sync-cases.ts"
import outputSyncRecording from "./output-sync-recording.json" with { type: "json" }
import { cases as shellCases } from "./shell-cases.ts"
import shellRecording from "./shell-recording.json" with { type: "json" }

const family = FAMILY.MAKE
const needs = [FAMILY.DASH]
const source = lock.upstream.archiveSha256
const jobservers = [
  { style: "fifo", auth: /^--jobserver-auth=fifo:\/.+/ },
  { style: "pipe", auth: /^--jobserver-auth=\d+,\d+\n$/ },
] as const
const authOption = "$(filter --jobserver-auth=%,$(MAKEFLAGS))"

function recursiveBuild({ style, auth }: (typeof jobservers)[number]): FamilyAcceptanceCase {
  return {
    name: `recursive make joins the ${style} jobserver`,
    family,
    needs,
    async run(session) {
      const folder = `/tmp/make-${style}`
      const { filesystem } = session
      await filesystem.mkdirp(folder)
      await filesystem.writeFile(
        `${folder}/Makefile`,
        `all:\n\t$(file >parent,${authOption})\n\t@$(MAKE) -f child.mk\n`,
      )
      await filesystem.writeFile(
        `${folder}/child.mk`,
        `all: a b c
\t$(file >child,${authOption})
a b c:
\t@printf '%s:%s:%s\\n' '$@' '$(MAKELEVEL)' '$(filter -j%,$(MAKEFLAGS))' > $@
`,
      )
      const request = commandRequest(
        [family, "--no-print-directory", "-j2", `--jobserver-style=${style}`],
        folder,
      )
      expectExecution(await session.exec(request), 0, "")
      const parent = await filesystem.readText(`${folder}/parent`)
      const child = await filesystem.readText(`${folder}/child`)
      assert(
        parent && auth.test(parent) && child === parent,
        `jobserver changed: ${parent} -> ${child}`,
      )
      for (const name of ["a", "b", "c"]) {
        const result = await filesystem.readText(`${folder}/${name}`)
        assert(result === `${name}:1:-j2\n`, `submake wrote ${result}`)
      }
    },
  }
}

/**
 * The command joins its descendants, so a shell left blocked on `read` prevents its end.
 * SIGINT goes to the whole group. The shell says that it got it, and ends only after make's handler has deleted the target:
 * if a child ends as the signal comes, make can report "wait: No child process" and exit with status 2.
 */
async function interrupt(session: FamilyAcceptanceSession, signal: number) {
  const folder = `/tmp/make-signal-${signal}`
  const { filesystem } = session
  await filesystem.mkdirp(folder)
  // For SIGTERM only make gets the signal. It has to forward it to the waiting shell.
  const interrupted = signal === Signal.SIGINT
  const trap = interrupted ? "trap 'echo got' INT; " : ""
  const next = interrupted ? "echo waiting" : "kill -TERM $$PPID"
  // The signal ends the first `read` of a shell with a trap, and the second one waits on. Both end when the input does.
  await filesystem.writeFile(
    `${folder}/Makefile`,
    `out:\n\t@${trap}echo partial > $@; echo ready; read start; ${next}; read line || read line\n`,
  )
  const input = openInput()
  const running = session.spawn({
    ...commandRequest([FAMILY.DASH, "-c", "exec make 2>&1"], folder),
    stdin: input.stdin,
  })
  try {
    await running.waitForOutput("ready\n")
    assert((await filesystem.readText(`${folder}/out`)) === "partial\n", "Recipe did not start")
    await input.write("go\n")
    if (interrupted) {
      await running.waitForOutput("waiting\n")
      await running.signal(signal)
      await running.waitForOutput("Deleting file 'out'\n")
      await running.waitForOutput("got\n")
      await input.write("end\n")
    }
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
  { ...linuxAcceptance(family, outputSyncCases, outputSyncRecording, source), needs },
  ...jobservers.map(recursiveBuild),
  {
    name: "make deletes unfinished targets on SIGINT and SIGTERM and ends its shell or waits for it",
    family,
    needs,
    async run(session) {
      await interrupt(session, Signal.SIGINT)
      await interrupt(session, Signal.SIGTERM)
    },
  },
]
