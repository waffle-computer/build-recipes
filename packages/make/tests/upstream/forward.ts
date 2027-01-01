import { readlinkSync, writeSync } from "node:fs"

/** How the test driver's `make` asks for a run on Waffle, and what it gets back. */
export interface MakeRequest {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  /** The open file behind stdin, stdout and stderr. A closed one has none. */
  readonly files: readonly (string | undefined)[]
}
export interface MakeAnswer {
  readonly status: number
  readonly signal?: number
  /** Base64 of what it wrote to a pipe. */
  readonly stdout: string
  readonly stderr: string
}

function openFile(fd: number): string | undefined {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`)
  } catch {
    return undefined
  }
}

/** `Bun.write` would truncate a log that make has just written. */
function writeAll(fd: number, bytes: Uint8Array) {
  for (let done = 0; done < bytes.length; ) done += writeSync(fd, bytes, done)
}

/** Runs make on Waffle in place of this process. The server sees when the driver ends this process, and ends make too. */
export async function forward(socket: string) {
  const request: MakeRequest = {
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    env: process.env,
    files: [0, 1, 2].map(openFile),
  }
  const response = await fetch("http://waffle/", {
    unix: socket,
    method: "POST",
    body: JSON.stringify(request),
  })
  if (!response.ok) throw new Error(await response.text())
  const { status, signal, stdout, stderr } = (await response.json()) as MakeAnswer
  writeAll(1, Buffer.from(stdout, "base64"))
  writeAll(2, Buffer.from(stderr, "base64"))
  if (signal) process.kill(process.pid, signal)
  process.exit(status)
}
