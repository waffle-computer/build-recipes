import type { Runtime } from "@waffle-os/runtime"
import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  expectExecution,
  type FamilyAcceptanceCase,
} from "../../../tools/acceptance/session.ts"
import { FAMILY, type CanonicalFamily } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }
import { folder, onTerminal, type Pager } from "./terminal.ts"

const ready = "NEXT"
const prompt = `-P${ready}`
const first = "row-01"
const logRows = 40
const last = `row-${logRows}`
const log = Array.from(
  { length: logRows },
  (_, i) => `row-${String(i + 1).padStart(2, "0")}\n`,
).join("")
const args = [prompt, "log"]
const alternate = "\x1b[?1049h"

function terminalCase(
  name: string,
  run: (runtime: Runtime) => Promise<void>,
  needs?: readonly CanonicalFamily[],
): FamilyAcceptanceCase {
  return {
    family: FAMILY.LESS,
    name,
    needs,
    async run({ runtime, filesystem }) {
      await filesystem.mkdirp(folder)
      try {
        await filesystem.writeFile(`${folder}/log`, log)
        await run(runtime)
      } finally {
        await filesystem.remove(folder)
      }
    },
  }
}

async function page(pager: Pager, keys: string, expected: string) {
  await pager.send(keys)
  const screen = await pager.until(ready)
  assert(screen.includes(expected), `Missing ${expected} in ${JSON.stringify(screen)}`)
}

async function resize(pager: Pager) {
  // If SIGWINCH arrives between printing NEXT and starting the read, less records it
  // but waits for a key to act on it. Give each resize a distinct height so we only
  // send q after the latest redraw.
  let rows = 12
  pager.resize(64, rows)
  const timer = setInterval(() => {
    if (rows + 1 >= logRows) return
    rows += 1
    pager.resize(64, rows)
  }, 500)
  try {
    for (;;) {
      const screen = await pager.until(ready)
      assert(screen.includes("row-11") && !screen.includes(`row-${rows}`), JSON.stringify(screen))
      if (screen.includes(`row-${rows - 1}`)) return
    }
  } finally {
    clearInterval(timer)
  }
}

async function navigate(runtime: Runtime) {
  await onTerminal(runtime, { args }, async (pager) => {
    const start = await pager.until(ready)
    assert(
      start.includes(alternate) && start.includes(first) && !start.includes("row-07"),
      JSON.stringify(start),
    )
    await page(pager, " ", "row-12")
    await page(pager, "/row-3[0]\n", "row-31")
    await page(pager, "?row-1[5]\n", "row-16")
    await page(pager, "G", last)
    await page(pager, "g", first)
    await resize(pager)
    await pager.send("q")
    await pager.until("\x1b[?1049l")
  })
}

async function display(runtime: Runtime) {
  const red = "\x1b[31mRED\x1b[0m"
  await runtime.filesystem.writeFile(`${folder}/display`, red + "x".repeat(50) + "clipped\n" + log)
  await onTerminal(runtime, { args: ["-RNSX", prompt, "display"] }, async (pager) => {
    const start = await pager.until(ready)
    assert(!start.includes(alternate) && !start.includes("clipped"), JSON.stringify(start))
    assert(
      start.includes(red) && start.includes("\x1b[1m2\x1b(B\x1b[m row-01"),
      JSON.stringify(start),
    )
    await pager.send("q")
  })
  await runtime.filesystem.writeFile(`${folder}/short`, "one screen\n")
  await onTerminal(runtime, { args: ["-FX", "short"] }, async (pager) => {
    const text = await pager.until("one screen")
    assert(!text.includes(alternate), JSON.stringify(text))
  })
}

async function append(runtime: Runtime) {
  const files = await runtime.filesystem.root(folder)
  try {
    const handle = await files.open("log", { access: "write", append: true })
    try {
      const bytes = new TextEncoder().encode("new line\n")
      assert((await handle.write(bytes)) === bytes.length, "short append")
    } finally {
      await handle.close()
    }
  } finally {
    await files.close()
  }
}

async function follow(runtime: Runtime) {
  await onTerminal(runtime, { args }, async (pager) => {
    await pager.until(ready)
    await pager.send("F")
    await pager.until("Waiting for data")
    await append(runtime)
    await pager.until("new line")
    await pager.until("Waiting for data")
    await pager.send("\x03")
    await pager.until(ready)
    await page(pager, "g", first)
    await pager.send("q")
  })
}

async function pipe(runtime: Runtime) {
  // Do not let less fall back to reading descriptor 2. Only /dev/tty supplies keys.
  const script = `printf '%s' '${log}' | less ${prompt} 2>diagnostics && echo returned && read value && echo "read=$value"`
  await onTerminal(runtime, { executable: "/bin/sh", args: ["-c", script] }, async (pager) => {
    await pager.until(ready)
    await page(pager, "G", last)
    await pager.send("q")
    await pager.until("returned")
    await pager.send("cooked")
    await pager.until("cooked")
    await pager.send("\x7f!\n")
    await pager.until("read=cooke!")
  })
}

async function shell(runtime: Runtime) {
  await onTerminal(runtime, { args, env: { LESSOPEN: "|echo prepared-%s" } }, async (pager) => {
    await pager.until("prepared-log")
    await pager.until(ready)
    await pager.send("!echo value-$((3+4))\n")
    await pager.until("value-7")
    await pager.until("!done")
    await pager.send("\n")
    await pager.until(ready)
    await pager.send("q")
  })
}

/** The text that follows Enter when a file opens. A failed helper would write its error in between. */
const opens = (text: string) => `\r\x1b[K...skipping...\r\n${text}\r\n`

/** How a prompt echoes a name, typed or completed, as recorded on Linux. */
const echoes = (name: string) =>
  Array.from(name, (character) => `${character}\b${character}`).join("\x1b[K")

const completes = (typed: string, name: string) =>
  `${echoes(typed)}${"\b\x1b[K".repeat(typed.length)}\x1b[K${echoes(name)}`

async function names(runtime: Runtime) {
  await runtime.filesystem.writeFile(`${folder}/other`, "inside other\n")
  await runtime.filesystem.writeFile(`${folder}/two words`, "inside spaces\n")
  await onTerminal(runtime, { args }, async (pager) => {
    await pager.until(ready)
    await page(pager, ":e o*r\n", opens("inside other"))
    await page(pager, ":e log\n", opens(first))
    await page(pager, ":e other\n", opens("inside other"))
    await pager.send(":e two\t")
    await pager.until(completes("two", "two\\ words"))
    await page(pager, "\n", opens("inside spaces"))
    await pager.send(":e oth\t")
    await pager.until(completes("oth", "other"))
    await page(pager, "\n", opens("inside other"))
    await pager.send("q")
  })
}

async function save(runtime: Runtime) {
  const script = `printf '%s' '${log}' | less ${prompt}`
  await onTerminal(runtime, { executable: "/bin/sh", args: ["-c", script] }, async (pager) => {
    await pager.until(ready)
    await pager.send("s saved\n")
    await pager.until(`${echoes("saved")}\r\x1b[K\r\x1b[K\x1b[7mLog file "saved"`)
    await pager.send("q")
  })
  const saved = await runtime.filesystem.readFile(`${folder}/saved`)
  assert(new TextDecoder().decode(saved) === log, "The saved file differs from the input")
}

const helperCase: FamilyAcceptanceCase = {
  family: FAMILY.LESS,
  name: "lessecho escapes the characters it is given",
  async run(session) {
    const executable = "/usr/libexec/lessecho"
    const argv = ["lessecho", "-e\\", "-n0x20", "-n0x2a", "--", "plain", "two words", "a*b"]
    const result = await session.exec({ executable, argv, cwd: "/", env: {} })
    expectExecution(result, 0, "plain two\\ words a\\*b\n")
  },
}

async function git(runtime: Runtime) {
  await runtime.filesystem.writeFile(`${folder}/empty`, "")
  await onTerminal(
    runtime,
    {
      executable: "/usr/bin/git",
      args: ["--paginate", "diff", "--no-index", "--color=always", "empty", "log"],
      env: { LESS: `-FRX ${prompt}` },
      status: 1,
    },
    async (pager) => {
      await pager.until("diff --git")
      await pager.until(ready)
      await page(pager, "G", `\x1b[32m+\x1b[m\x1b[32m${last}\x1b[m`)
      await pager.send("q")
    },
  )
}

export const lessAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(FAMILY.LESS, cases, recording, lock.upstream.archiveSha256),
  helperCase,
  terminalCase("less pages, searches both ways, jumps and resizes", navigate),
  terminalCase("less displays color, numbers, clipped lines and a single screen", display),
  terminalCase("less follows new data until Ctrl-C", follow),
  terminalCase("less reads keys while paging a pipe and restores the terminal", pipe, [
    FAMILY.DASH,
  ]),
  terminalCase("less runs LESSOPEN and a shell escape", shell, [FAMILY.DASH]),
  terminalCase("less opens files by pattern, completed name and plain name", names, [FAMILY.DASH]),
  terminalCase("less saves piped input to a named file", save, [FAMILY.DASH]),
  terminalCase("less pages a Git diff", git, [FAMILY.GIT_WASI]),
]
