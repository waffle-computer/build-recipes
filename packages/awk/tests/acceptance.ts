import { Signal } from "../../../tools/acceptance/launch.ts"
import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectBytes,
  expectExecution,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { startBrowserPtyShell } from "../../../tools/browser/shell-acceptance.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

const SIGFPE = 8
const decoder = new TextDecoder()
const awk = (program: string) => commandRequest([FAMILY.AWK, program])
const shell = [FAMILY.DASH]
/** What awk adds to the number of a signal that ended the command. */
const SIGNAL_STATUS = 256
const CTRL_C = "\x03"
const IS_GONE = 'if kill -0 "$1" 2>/dev/null; then exit 1; fi'
const UNTIL_GONE = 'while kill -0 "$1" 2>/dev/null; do :; done'

async function checkChildGone(
  session: FamilyAcceptanceSession,
  output: Uint8Array,
  script: typeof IS_GONE | typeof UNTIL_GONE,
) {
  const pid = decoder.decode(output).match(/^child=(\d+)\n$/)?.[1]
  assert(pid, "Expected the shell's PID")
  const check = commandRequest([FAMILY.DASH, "-c", script, "sh", pid])
  expectExecution(await session.exec(check), 0, "")
}

async function interruptChild(session: FamilyAcceptanceSession) {
  // The shell waits for more input on awk's pipe until the parent is interrupted.
  const running = session.spawn(
    awk('BEGIN {print "start" | "read x; echo child=$$; read more"; for (;;) {}}'),
  )
  await running.waitForOutput("\n")
  await running.signal(Signal.SIGINT)
  const exit = await running.exit
  assert(exit.kind === "signaled" && exit.code === Signal.SIGINT, JSON.stringify(exit))
  // Nobody waits for the shell any more. It ends on its own at the end of its input.
  await checkChildGone(session, running.output().stdout, UNTIL_GONE)
}

async function interruptAfterSystem(session: FamilyAcceptanceSession) {
  const { exit, stdout, stderr } = await session.exec(
    awk(
      'BEGIN {system("true"); "kill -INT $PPID; echo late" | getline v; print "not interrupted"}',
    ),
  )
  assert(exit.kind === "signaled" && exit.code === Signal.SIGINT, JSON.stringify(exit))
  expectBytes(stdout, "", "output after SIGINT")
  expectBytes(stderr, "", "SIGINT diagnostic")
}

async function interruptOnTerminal({ runtime }: FamilyAcceptanceSession) {
  const program = 'BEGIN {print "status", system("echo ready; read line")}'
  const terminal = startBrowserPtyShell(runtime, "/usr/bin/awk", [program], {})
  try {
    const ready = await terminal.waitFor("ready")
    await terminal.send(CTRL_C)
    await terminal.waitFor(`${SIGNAL_STATUS + Signal.SIGINT}`, ready)
    assert((await terminal.waitForExit()) === 0, "awk goes on after its command was interrupted")
  } finally {
    await terminal.close()
  }
}

async function orderInFile(session: FamilyAcceptanceSession) {
  const program =
    'BEGIN {print "one"; system("echo two"); print "three"; c="read v; echo $v"; print "four" | c; close(c); print "five"; "echo six >&2; echo seven" | getline v; print v}'
  const file = "/tmp/awk-order"
  const script = `awk "$1" >${file} 2>&1`
  const request = commandRequest([FAMILY.DASH, "-c", script, "sh", program])
  expectExecution(await session.exec(request), 0, "")
  const written = await session.filesystem.readText(file)
  assert(written === "one\ntwo\nthree\nfour\nfive\nsix\nseven\n", JSON.stringify(written))
}

async function implicitClose(session: FamilyAcceptanceSession) {
  const { exit, stdout, stderr } = await session.exec(
    awk('BEGIN {print "start" | "read x; echo child=$$; read more"}'),
  )
  assert(exit.kind === "exited" && exit.code === 0, JSON.stringify(exit))
  expectBytes(stderr, "", "pipe diagnostic")
  await checkChildGone(session, stdout, IS_GONE)
}

async function floatingPointSignal(session: FamilyAcceptanceSession) {
  const running = session.spawn(awk('BEGIN {print "ready"; fflush(); for (;;) {}}'))
  await running.waitForOutput("ready\n")
  await running.signal(SIGFPE)
  const exit = await running.exit
  expectExecution(
    { ...running.output(), exit },
    2,
    "ready\n",
    "/usr/bin/awk: floating point exception: Unknown error\n source line number 1\n",
  )
  expectExecution(await session.exec(awk("BEGIN {print 6/4}")), 0, "1.5\n")
}

async function missingCommands(session: FamilyAcceptanceSession) {
  const scripts = [
    'system("absent-awk-command")',
    '"absent-awk-command" | getline v',
    'print "data" | "read v; absent-awk-command"',
  ]
  for (const script of scripts) {
    const result = await session.exec(awk(`BEGIN { ${script} }`))
    expectExecution(result, 0, "", "sh: 1: absent-awk-command: not found\n")
  }
}

async function earlyReader(session: FamilyAcceptanceSession) {
  const result = await session.exec(awk('BEGIN {for(i=1;i<=100000;i++) print i | "head -n 1"}'))
  const { exit } = result
  assert(exit.kind === "signaled" && exit.code === Signal.SIGPIPE, JSON.stringify(exit))
  expectBytes(result.stdout, "1\n", "first line")
  expectBytes(result.stderr, "", "early reader diagnostic")
}

export const awkProcessCases: readonly FamilyAcceptanceCase[] = [
  {
    name: "SIGFPE terminates only its own awk invocation",
    family: FAMILY.AWK,
    run: floatingPointSignal,
  },
  {
    name: "all three awk command forms preserve shell diagnostics",
    family: FAMILY.AWK,
    needs: shell,
    run: missingCommands,
  },
  { ...linuxAcceptance(FAMILY.AWK, cases, recording, lock.upstream.archiveSha256), needs: shell },
  {
    name: "awk closes its last pipe and reaps the shell",
    family: FAMILY.AWK,
    needs: shell,
    run: implicitClose,
  },
  {
    name: "SIGINT interrupts awk with a child waiting for input",
    family: FAMILY.AWK,
    needs: shell,
    run: interruptChild,
  },
  {
    name: "SIGINT ends awk again once system() is over",
    family: FAMILY.AWK,
    needs: shell,
    run: interruptAfterSystem,
  },
  {
    name: "Ctrl-C in a terminal ends the command and awk reads its status",
    family: FAMILY.AWK,
    needs: shell,
    run: interruptOnTerminal,
  },
  {
    name: "awk and its commands write one file in order",
    family: FAMILY.AWK,
    needs: shell,
    run: orderInFile,
  },
  {
    name: "awk receives SIGPIPE when head exits",
    family: FAMILY.AWK,
    needs: [FAMILY.DASH, FAMILY.COREUTILS],
    run: earlyReader,
  },
]
