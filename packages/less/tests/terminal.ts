import type { Runtime } from "@waffle-os/runtime"
import { assert, expectExit } from "../../../tools/acceptance/session.ts"

const encoder = new TextEncoder()
const DEADLINE_MS = 60_000
export const folder = "/tmp/pager"
const env = {
  HOME: folder,
  TERM: "xterm-256color",
  PATH: "/usr/bin:/bin",
  LC_ALL: "C",
  LESSHISTFILE: "-",
}

export interface Pager {
  send(keys: string): Promise<void>
  until(marker: string): Promise<string>
  resize(cols: number, rows: number): void
}

interface Command {
  executable?: string
  args: readonly string[]
  env?: Record<string, string>
  status?: number
}

/** Consume each prompt once, including when the next write arrives in the same chunk. */
function dialogue(
  terminal: ReturnType<Runtime["openTerminal"]>,
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Pager {
  const decoder = new TextDecoder()
  let pending = ""
  return {
    async send(keys) {
      const bytes = encoder.encode(keys)
      let offset = 0
      while (offset < bytes.length) {
        await terminal.writable()
        offset += terminal.write(bytes.subarray(offset))
      }
    },
    async until(marker) {
      while (!pending.includes(marker)) {
        const { value, done } = await reader.read()
        assert(!done, `Missing ${marker} in ${JSON.stringify(pending)}`)
        pending += decoder.decode(value, { stream: true })
      }
      const end = pending.indexOf(marker) + marker.length
      const seen = pending.slice(0, end)
      pending = pending.slice(end)
      return seen
    },
    resize: (cols, rows) => terminal.resize(cols, rows),
  }
}

export async function onTerminal(
  runtime: Runtime,
  command: Command,
  run: (pager: Pager) => Promise<void>,
) {
  const terminal = runtime.openTerminal({ cols: 40, rows: 7 })
  const reader = terminal.output.getReader()
  const proc = runtime.spawn(command.executable ?? "/usr/bin/less", command.args, {
    terminal,
    cwd: folder,
    env: { ...env, ...command.env },
    deadlineMs: DEADLINE_MS,
  })
  async function finish() {
    try {
      return await proc.result
    } finally {
      await terminal.closeAndDrain()
    }
  }
  const finished = finish()
  try {
    await run(dialogue(terminal, reader))
    const { exit } = await finished
    assert(exit, "Pager did not exit")
    expectExit(exit, command.status ?? 0)
  } finally {
    terminal.close()
    await proc.kill()
    await finished
    reader.releaseLock()
  }
}
