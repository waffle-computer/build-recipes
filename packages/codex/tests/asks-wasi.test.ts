import { afterAll, beforeAll, expect, test } from "bun:test"
import type { Runtime } from "@waffle-os/runtime"
import { Terminal } from "@xterm/headless"
import { builtInModels, CODEX, guestWithCodex, HOME, WORK } from "./guest.ts"
import { ModelServer } from "./model-server.ts"

/** Only a hang takes that long. A busy machine can need a minute until the first words of Codex. */
const TEST_TIMEOUT_MS = 600_000
/** This one calls its tools one by one on every system. */
const MODEL = "gpt-5.5"
const KEY = { ENTER: "\r", ESCAPE: "\u001b", INTERRUPT: "\u0003" } as const
const QUESTION = { COMMAND: /Would you like to run/, EDIT: /Would you like to make/ } as const
const SIZE = { cols: 120, rows: 40 } as const
const env = { HOME, PATH: "/usr/bin", TERM: "xterm-256color" }

const server = new ModelServer(builtInModels)
let runtime: Runtime

beforeAll(async () => {
  runtime = await guestWithCodex()
}, TEST_TIMEOUT_MS)

afterAll(() => runtime?.dispose())

const exists = async (path: string) => (await runtime.filesystem.lookup(path)) !== undefined
const pause = (ms: number) => new Promise((next) => setTimeout(next, ms))

/** The time limit of the test ends this. */
async function appears(path: string) {
  while (!(await exists(path))) await pause(100)
}

/** Codex in a terminal. */
function inTerminal(args: readonly string[]) {
  const terminal = runtime.openTerminal(SIZE)
  const run = runtime.spawn(CODEX, Array.from(args), {
    cwd: WORK,
    env,
    terminal,
    networkEgress: server.egress,
  })
  // Codex writes only what has changed on the screen, so its words are whole only there.
  const screen = new Terminal({ ...SIZE, allowProposedApi: true })
  void terminal.output.pipeTo(
    new WritableStream({
      write: (bytes: Uint8Array) => new Promise<void>((next) => screen.write(bytes, next)),
    }),
  )
  function shown(): string {
    const { active } = screen.buffer
    const line = (row: number) => active.getLine(active.viewportY + row)?.translateToString(true)
    return Array.from({ length: SIZE.rows }, (_, row) => line(row) ?? "").join("\n")
  }
  async function press(keys: string) {
    // The UI takes keys that come right behind each other for a paste.
    await pause(500)
    await terminal.write(new TextEncoder().encode(keys))
  }
  async function until(words: RegExp, isThere = true) {
    const end = Date.now() + TEST_TIMEOUT_MS / 4
    while (words.test(shown()) !== isThere) {
      if (Date.now() > end) throw new Error(`${isThere ? "No" : "Still"} ${words} in:\n${shown()}`)
      await pause(100)
    }
  }
  return {
    until,
    press,
    async say(text: string) {
      await press(text)
      await press(KEY.ENTER)
    },
    /** Waits for the question and answers it with this key. */
    async answer(question: RegExp, key: string) {
      await until(question)
      await press(key)
      await until(question, false)
    },
    result: run.result,
  }
}

/** The ID of the only saved task. Its file ends with it. */
async function savedTask(): Promise<string> {
  const files = (await runtime.filesystem.listFiles(`${HOME}/.codex/sessions`)) as string[]
  const ids = files.map((name) => /([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/.exec(name)?.[1])
  expect(ids).toEqual([expect.any(String)])
  return ids[0]!
}

// There is no shell here. A command that nobody was asked about would fail, and its question would be missing.
test(
  "a task that ran without questions asks as soon as it is open in the terminal UI, and a no holds",
  async () => {
    const begun = await runtime.run(
      CODEX,
      ["exec", "--skip-git-repo-check", "-m", MODEL, "Create: by-exec.txt"],
      { cwd: WORK, env, networkEgress: server.egress },
    )
    expect(begun.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(await exists(`${WORK}/by-exec.txt`)).toBe(true)

    const codex = inTerminal(["--no-daemon", "resume", await savedTask(), "-m", MODEL])
    await codex.until(/Ask Codex/)
    await codex.say("Create: refused.txt")
    await codex.until(QUESTION.EDIT)
    // Codex sends other requests too, for example for a title.
    const asked = server.requests.map((request) => JSON.stringify(request))
    const isCarriedOn = (text: string) =>
      text.includes("Create: refused.txt") && text.includes("Create: by-exec.txt")
    expect(asked.some(isCarriedOn)).toBe(true)
    await codex.answer(QUESTION.EDIT, KEY.ESCAPE)
    await codex.say("Run: mkdir refused")
    await codex.answer(QUESTION.COMMAND, KEY.ESCAPE)
    await codex.until(/You canceled the request to run mkdir refused/)
    await codex.say("Create: allowed.txt")
    await codex.until(QUESTION.EDIT)
    expect(await exists(`${WORK}/allowed.txt`)).toBe(false)
    await codex.answer(QUESTION.EDIT, KEY.ENTER)
    await appears(`${WORK}/allowed.txt`)
    expect(await exists(`${WORK}/refused.txt`)).toBe(false)
    await codex.press(KEY.INTERRUPT)
    await codex.press(KEY.INTERRUPT)
    await codex.result
  },
  TEST_TIMEOUT_MS,
)
