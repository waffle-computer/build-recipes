import type { Runtime } from "@waffle-os/runtime"
import { Signal } from "../../../tools/acceptance/launch.ts"
import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectBytes,
  expectExecution,
  openInput,
  stdinCommandRequest,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

/** What a recording can't hold: processes at the same time, a killed writer, a terminal, and Waffle's differences. */

const FOLDER = "/tmp/sqlite3-guest"
const ENVIRONMENT = { HOME: FOLDER, LC_ALL: "C", TZ: "UTC" } as const
const WRITERS = 4
const ROWS_OF_EACH = 100
const TERMINAL_WAIT_MS = 30_000
const decoder = new TextDecoder()

type Session = FamilyAcceptanceSession
type Check = (session: Session) => Promise<void>

const request = (args: readonly string[]) =>
  commandRequest(["sqlite3"].concat(args), FOLDER, ENVIRONMENT)
const run = (session: Session, ...args: readonly string[]) => session.exec(request(args))
const runScript = (session: Session, script: string, ...args: readonly string[]) =>
  session.exec(stdinCommandRequest(["sqlite3"].concat(args), script, FOLDER, ENVIRONMENT))

/** A shell that waits for its next line, so that a test decides when it goes on. */
function openShell(session: Session, ...args: readonly string[]) {
  const input = openInput()
  const program = session.spawn({ ...request(args), stdin: input.stdin })
  return { ...program, write: input.write, close: input.close }
}

/** Each check starts in an empty folder. */
function guestCase(name: string, check: Check): FamilyAcceptanceCase {
  return {
    name,
    family: FAMILY.SQLITE3,
    run: async (session) => {
      await session.filesystem.remove(FOLDER)
      await session.filesystem.mkdirp(FOLDER)
      await check(session)
      await session.filesystem.remove(FOLDER)
    },
  }
}

const writersAtOnce: Check = async (session) => {
  expectExecution(await run(session, "shared.db", "CREATE TABLE t(writer, n)"), 0, "")
  const scripts = Array.from({ length: WRITERS }, (_, writer) => {
    const rows = Array.from(
      { length: ROWS_OF_EACH },
      (_row, n) => `INSERT INTO t VALUES(${writer},${n});\n`,
    )
    return `.timeout 60000\n${rows.join("")}`
  })
  const results = await Promise.all(
    scripts.map((script) => runScript(session, script, "-bail", "shared.db")),
  )
  for (const result of results) expectExecution(result, 0, "")
  expectExecution(
    await run(
      session,
      "shared.db",
      "SELECT count(*), count(DISTINCT writer * 1000 + n) FROM t; PRAGMA integrity_check",
    ),
    0,
    `${WRITERS * ROWS_OF_EACH}|${WRITERS * ROWS_OF_EACH}\nok\n`,
  )
}

const BUSY = "Error in 2nd command line argument: database is locked\n"
const EXCLUDED = "Parse error in 2nd command line argument: database is locked (5)\n"

const lockHolds: Check = async (session) => {
  expectExecution(
    await run(session, "held.db", "CREATE TABLE t(x); INSERT INTO t VALUES('old')"),
    0,
    "",
  )
  const writer = openShell(session, "held.db")
  await writer.write("BEGIN IMMEDIATE;\nINSERT INTO t VALUES('new');\n.print written\n")
  await writer.waitForOutput("written")
  expectExecution(await run(session, "held.db", "SELECT x FROM t"), 0, "old\n")
  expectExecution(await run(session, "held.db", "INSERT INTO t VALUES('lost')"), 1, "", BUSY)
  await writer.write("COMMIT;\nBEGIN EXCLUSIVE;\n.print exclusive\n")
  await writer.waitForOutput("exclusive")
  expectExecution(await run(session, "held.db", "SELECT x FROM t"), 1, "", EXCLUDED)
  await writer.close()
  await writer.exit
  expectExecution(await run(session, "held.db", "SELECT x FROM t"), 0, "old\nnew\n")
}

/** The cache is too small for the change, so changed pages are in the database before the commit. */
const HALF_WRITTEN = [
  "PRAGMA cache_size=5;",
  "BEGIN;",
  "UPDATE t SET x = 'half';",
  ".print half",
  "",
].join("\n")

const killedWriter: Check = async (session) => {
  expectExecution(
    await run(
      session,
      "killed.db",
      "CREATE TABLE t(x); INSERT INTO t SELECT hex(zeroblob(500)) || value FROM generate_series(1,2000)",
      ".output before.txt",
      ".dump",
    ),
    0,
    "",
  )
  const { filesystem } = session
  const before = await filesystem.readFile(`${FOLDER}/killed.db`)
  const writer = openShell(session, "killed.db")
  await writer.write(HALF_WRITTEN)
  await writer.waitForOutput("half")
  await writer.signal(Signal.SIGKILL)
  const exit = await writer.exit
  assert(exit.kind !== "exited", `The writer was killed: ${JSON.stringify(exit)}`)
  assert(await filesystem.lookup(`${FOLDER}/killed.db-journal`), "The journal stays")
  const torn = await filesystem.readFile(`${FOLDER}/killed.db`)
  assert(torn && before && !sameBytes(torn, before), "The database is half written")

  expectExecution(
    await run(
      session,
      "killed.db",
      "SELECT count(*), sum(x = 'half') FROM t; PRAGMA integrity_check",
      ".output after.txt",
      ".dump",
    ),
    0,
    "2000|0\nok\n",
  )
  assert(!(await filesystem.lookup(`${FOLDER}/killed.db-journal`)), "The next reader rolls back")
  assert(
    (await filesystem.readText(`${FOLDER}/after.txt`)) ===
      (await filesystem.readText(`${FOLDER}/before.txt`)),
    "Every row is back",
  )
}

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, index) => byte === right[index])

/** Without memory that processes share, a database keeps its rollback journal. One process alone may use WAL. */
const writeAheadLog: Check = async (session) => {
  expectExecution(
    await run(
      session,
      "wal.db",
      "PRAGMA journal_mode=wal; CREATE TABLE t(x); INSERT INTO t VALUES(1); SELECT count(*) FROM t",
    ),
    0,
    "delete\n1\n",
  )
  const alone = openShell(session, "wal.db")
  await alone.write(
    "PRAGMA locking_mode=exclusive;\nPRAGMA journal_mode=wal;\nINSERT INTO t VALUES(2);\n.print logged\n",
  )
  await alone.waitForOutput("logged")
  expectBytes(alone.output().stdout, "exclusive\nwal\nlogged\n", "WAL with an exclusive lock")
  await alone.signal(Signal.SIGKILL)
  await alone.exit

  const refused = await run(session, "wal.db", "SELECT count(*) FROM t")
  expectExecution(refused, 1, "", WAL_REFUSED)
  expectExecution(
    await run(
      session,
      "wal.db",
      "PRAGMA locking_mode=exclusive; SELECT count(*) FROM t; PRAGMA integrity_check; PRAGMA journal_mode=delete",
    ),
    0,
    "exclusive\n2\nok\ndelete\n",
  )
  expectExecution(await run(session, "wal.db", "SELECT count(*) FROM t"), 0, "2\n")
}

const WAL_REFUSED = "Parse error in 2nd command line argument: unable to open database file (14)\n"

const startupFile: Check = async (session) => {
  await session.filesystem.writeFile(`${FOLDER}/.sqliterc`, ".mode json\n")
  expectExecution(await run(session, ":memory:", "SELECT 1 AS one"), 0, '[{"one":1}]\n')
}

/** SQLite leaves pipes to commands out of every WASI build. */
const commandPipes: Check = async (session) => {
  expectExecution(
    await run(session, ":memory:", ".output |cat", "SELECT 1"),
    1,
    "",
    "Error: pipes are not supported in this OS\n",
  )
}

const facts: Check = async (session) => {
  const { stdout } = await run(session, "-version")
  const text = decoder.decode(stdout)
  assert(text.startsWith(`${lock.upstream.version} `) && text.endsWith("(32-bit)\n"), text)
  // Upstream's own choice for WASI is `unix-dotfile`, whose lock outlives a killed process.
  expectExecution(await run(session, "facts.db", "CREATE TABLE t(x)", ".vfsname main"), 0, "unix\n")
}

function openTerminal(runtime: Runtime, args: readonly string[]) {
  const terminal = runtime.openTerminal({ cols: 80, rows: 24 })
  const state = { text: "" }
  const text = decodeTo(terminal.output, state)
  const command = runtime.spawn("/usr/bin/sqlite3", args, {
    cwd: FOLDER,
    env: { ...ENVIRONMENT, PATH: "/usr/bin:/bin", TERM: "xterm" },
    terminal,
  })
  const waitFor = async (needle: string) => {
    const deadline = performance.now() + TERMINAL_WAIT_MS
    while (!state.text.includes(needle)) {
      assert(performance.now() < deadline, `No ${needle} in ${JSON.stringify(state.text)}`)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  /** Sends keys once the text before them is there, and returns what came until the next text. */
  const type = async (keys: string, next: string) => {
    state.text = ""
    terminal.write(new TextEncoder().encode(keys))
    await waitFor(next)
    return state.text.replaceAll("\r\n", "\n")
  }
  const end = async () => {
    await command.kill().catch(() => undefined)
    terminal.close()
    await text
  }
  return { command, terminal, waitFor, type, end }
}

async function decodeTo(output: ReadableStream<Uint8Array>, state: { text: string }) {
  const stream = new TextDecoder()
  for await (const chunk of output) state.text += stream.decode(chunk, { stream: true })
}

const PROMPT = "terminal.db\u001b[0m-> "
const CONTINUES = ";\u001b[0m-> "

/** The terminal's own line editing: backspace, and Ctrl-U for the line. Ctrl-C stops a query, Ctrl-D ends. */
const onTerminal: Check = async ({ runtime }) => {
  const shell = openTerminal(runtime, ["terminal.db"])
  try {
    await shell.waitFor(PROMPT)
    await shell.type("CREATE TABLE t(x);\r", PROMPT)
    const unfinished = await shell.type("INSERT INTO t\r", CONTINUES)
    assert(!unfinished.includes(PROMPT), "An unfinished statement gets the second prompt")
    await shell.type("VALUES('é🧇');\r", PROMPT)
    const corrected = await shell.type("nonsense\x15SELECT x, 1+2 FROM s\x7ft;\r", PROMPT)
    assert(corrected.includes("│ é🧇 │   3 │"), corrected)
    await shell.type(
      "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c) SELECT sum(n) FROM c;\r",
      "FROM c;",
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    const stopped = await shell.type("\x03", PROMPT)
    assert(stopped.includes("interrupted"), stopped)
    await shell.type("SELECT 1;\r", PROMPT)
    shell.terminal.write(new Uint8Array([4]))
    const { exit } = await shell.command.result
    assert(
      exit?.kind === "exited" && exit.code === 1,
      `A stopped query counts as an error: ${JSON.stringify(exit)}`,
    )
  } finally {
    await shell.end()
  }
}

const shellCommands: Check = async (session) => {
  expectExecution(
    await run(session, ":memory:", ".shell echo from the shell; exit 3", "SELECT 'next'"),
    0,
    "from the shell\nnext\n",
    "System command returns 768\n",
  )
}

export const sqlite3AcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(FAMILY.SQLITE3, cases, recording, lock.upstream.archiveSha256),
  guestCase(`sqlite3 keeps every row of ${WRITERS} writers at once`, writersAtOnce),
  guestCase("sqlite3 keeps others out while a process holds a lock", lockHolds),
  guestCase("sqlite3 rolls back what a killed writer left half done", killedWriter),
  guestCase("sqlite3 uses a write-ahead log in one process alone", writeAheadLog),
  guestCase("sqlite3 reads .sqliterc in HOME", startupFile),
  guestCase("sqlite3 names what SQLite leaves out on WASI", commandPipes),
  guestCase("sqlite3 reports its version and platform", facts),
  guestCase("sqlite3 edits lines and stops a query on a terminal", onTerminal),
  { ...guestCase("sqlite3 runs a shell command", shellCommands), needs: [FAMILY.DASH] },
]
