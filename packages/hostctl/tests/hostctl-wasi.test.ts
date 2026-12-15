import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import { Signal } from "@waffle-os/runtime/adapter/host"
import {
  defineProgramPackage,
  installPrograms,
  type PreparedReceipt,
} from "@waffle-os/runtime/programs"

setDefaultTimeout(30_000)

const PACKAGE_ROOT = resolve(import.meta.dirname, "..")
const HOSTCTL_WASM = resolve(PACKAGE_ROOT, "dist/hostctl.wasm")
const HOSTCTL_DERIVATION = resolve(PACKAGE_ROOT, "dist/hostctl-program.json")

const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()

const LOCAL_OP = {
  ACCEPTED: "accepted",
  REPLY: "reply",
  RECEIVE: "receive",
  SEND: "send",
  CLOSE: "close",
} as const

const EXIT_KIND = {
  EXITED: "exited",
} as const

interface ReceivedHostRequest {
  readonly cmd: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly pid: number
}

type LocalEvent =
  | {
      readonly op: typeof LOCAL_OP.ACCEPTED
      readonly client: number
      readonly credentials: { readonly pid: number; readonly uid: number; readonly gid: number }
    }
  | {
      readonly op: typeof LOCAL_OP.REPLY
      readonly id: number
      readonly errno: number
      readonly data?: Uint8Array
    }

function loadHostctlPackage() {
  const bytes = new Uint8Array(readFileSync(HOSTCTL_WASM))
  const derivation = JSON.parse(readFileSync(HOSTCTL_DERIVATION, "utf8")) as {
    readonly operations: readonly {
      readonly operation?: string
      readonly receipt?: PreparedReceipt
    }[]
  }
  const prepared = derivation.operations.find(
    (entry) => entry.operation === "wafflify-process",
  )?.receipt
  if (!prepared) throw new Error("Missing wafflify-process receipt in hostctl-program.json")
  return defineProgramPackage({
    name: "hostctl",
    programs: [
      {
        path: "/usr/bin/hostctl",
        aliases: ["/usr/bin/pkg", "/usr/bin/status", "/usr/bin/save", "/usr/bin/reset"],
        prepared,
        source: async () => bytes,
      },
    ],
  })
}

async function withHostctlRuntime(body: (runtime: Runtime) => Promise<void>): Promise<void> {
  const runtime = createRuntime({ filesystem: { storage: "memory" } })
  try {
    await installPrograms(runtime, [loadHostctlPackage()])
    await body(runtime)
  } finally {
    await runtime.dispose()
  }
}

interface MockServerHandlerContext {
  readonly req: ReceivedHostRequest
  readonly sendFrame: (frame: Record<string, unknown>) => Promise<void>
  readonly waitForCancelOrClose: () => Promise<{ readonly cancelled: boolean }>
}

async function startMockHostServer(
  runtime: Runtime,
  handler: (ctx: MockServerHandlerContext) => Promise<void>,
): Promise<{
  readonly requests: readonly ReceivedHostRequest[]
  readonly close: () => Promise<void>
}> {
  await runtime.filesystem.mkdirp("/run")
  const dir = await runtime.filesystem.directoryHandle("/run")
  const network = await runtime.network()
  let listener: Awaited<ReturnType<typeof network.listenLocal>>
  try {
    listener = await network.listenLocal({
      directory: dir.handle,
      name: "waffle-host.sock",
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    })
  } finally {
    dir.release()
  }

  const requests: ReceivedHostRequest[] = []
  let nextId = 1
  const pending = new Map<number, (ev: Extract<LocalEvent, { op: "reply" }>) => void>()

  const callPort = (msg: Record<string, unknown>) =>
    new Promise<Extract<LocalEvent, { op: "reply" }>>((resolve) => {
      const id = nextId++
      pending.set(id, resolve)
      listener.port.postMessage({ id, ...msg })
    })

  const sendFrame = async (client: number, frame: Record<string, unknown>) => {
    await callPort({
      op: LOCAL_OP.SEND,
      client,
      data: ENCODER.encode(`${JSON.stringify(frame)}\n`),
    })
  }

  const handleClient = async (client: number, pid: number) => {
    let buffered = ""
    for (;;) {
      const reply = await callPort({ op: LOCAL_OP.RECEIVE, client, length: 4096, capacity: 0 })
      if (reply.errno !== 0 || !reply.data || reply.data.byteLength === 0) break
      buffered += DECODER.decode(reply.data, { stream: true })
      const nl = buffered.indexOf("\n")
      if (nl === -1) continue
      const parsed = JSON.parse(buffered.slice(0, nl)) as Omit<ReceivedHostRequest, "pid">
      const rest = buffered.slice(nl + 1)
      const req: ReceivedHostRequest = { ...parsed, pid }
      requests.push(req)
      await handler({
        req,
        sendFrame: (frame) => sendFrame(client, frame),
        waitForCancelOrClose: async () => {
          if (rest.includes('"cancel"')) return { cancelled: true }
          for (;;) {
            const next = await callPort({ op: LOCAL_OP.RECEIVE, client, length: 4096, capacity: 0 })
            if (next.errno !== 0 || !next.data || next.data.byteLength === 0) {
              return { cancelled: false }
            }
            const text = DECODER.decode(next.data)
            if (text.includes('"cancel"')) return { cancelled: true }
          }
        },
      })
      break
    }
    await callPort({ op: LOCAL_OP.CLOSE, client })
  }

  listener.port.onmessage = ({ data }: MessageEvent<LocalEvent>) => {
    if (data.op === LOCAL_OP.REPLY) {
      const resolve = pending.get(data.id)
      pending.delete(data.id)
      resolve?.(data)
      return
    }
    if (data.op === LOCAL_OP.ACCEPTED) {
      void handleClient(data.client, data.credentials.pid)
    }
  }

  return {
    requests,
    async close() {
      await listener.close()
      listener.port.close()
    },
  }
}

async function handleDispatchRequest({ req, sendFrame }: MockServerHandlerContext): Promise<void> {
  if (req.cmd === "status") {
    await sendFrame({ type: "stdout", data: `OPFS: ok cwd=${req.cwd}\n` })
    await sendFrame({ type: "exit", code: 0 })
    return
  }
  if (req.cmd === "pkg") {
    await sendFrame({ type: "stdout", data: `list:${req.argv.join(",")}\n` })
    await sendFrame({ type: "stderr", data: "cached\n" })
    await sendFrame({ type: "exit", code: 0 })
    return
  }
  if (req.cmd === "save") {
    await sendFrame({ type: "error", message: "OPFS quota exceeded", code: 7 })
    return
  }
  if (req.cmd === "reset") {
    await sendFrame({ type: "stderr", data: "reset: requires host confirmation\n" })
    await sendFrame({ type: "exit", code: 1 })
    return
  }
  await sendFrame({ type: "exit", code: 2 })
}

async function runDispatchTest(runtime: Runtime): Promise<void> {
  await runtime.filesystem.mkdirp("/home/user")
  const server = await startMockHostServer(runtime, handleDispatchRequest)
  try {
    const statusRun = await runtime.run("/usr/bin/status", [], { cwd: "/home/user" })
    expect(statusRun.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 0 })
    expect(DECODER.decode(statusRun.stdout.bytes)).toBe("OPFS: ok cwd=/home/user\n")
    expect(DECODER.decode(statusRun.stderr.bytes)).toBe("")

    const pkgRun = await runtime.run("/usr/bin/pkg", ["install", "jq"], { cwd: "/home/user" })
    expect(pkgRun.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 0 })
    expect(DECODER.decode(pkgRun.stdout.bytes)).toBe("list:install,jq\n")
    expect(DECODER.decode(pkgRun.stderr.bytes)).toBe("cached\n")

    const subcmdRun = await runtime.run("/usr/bin/hostctl", ["pkg", "list"], {
      cwd: "/home/user",
    })
    expect(subcmdRun.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 0 })
    expect(DECODER.decode(subcmdRun.stdout.bytes)).toBe("list:list\n")

    const saveRun = await runtime.run("/usr/bin/save", [], { cwd: "/home/user" })
    expect(saveRun.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 7 })
    expect(DECODER.decode(saveRun.stderr.bytes)).toBe("save: OPFS quota exceeded\n")

    // Piped stdin ("y\n") must never satisfy reset confirmation or alter wire request.
    const resetRun = await runtime.run("/usr/bin/reset", [], {
      cwd: "/home/user",
      stdin: ENCODER.encode("y\n"),
    })
    expect(resetRun.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 1 })
    expect(DECODER.decode(resetRun.stderr.bytes)).toBe("reset: requires host confirmation\n")

    expect(server.requests.map((r) => [r.cmd, r.argv, r.cwd])).toEqual([
      ["status", [], "/home/user"],
      ["pkg", ["install", "jq"], "/home/user"],
      ["pkg", ["list"], "/home/user"],
      ["save", [], "/home/user"],
      ["reset", [], "/home/user"],
    ])
  } finally {
    await server.close()
  }
}

async function runSigintCancelTest(runtime: Runtime): Promise<void> {
  let sawCancel = false
  let resolveAccepted!: () => void
  const accepted = new Promise<void>((resolve) => {
    resolveAccepted = resolve
  })
  const server = await startMockHostServer(runtime, async ({ waitForCancelOrClose }) => {
    resolveAccepted()
    const outcome = await waitForCancelOrClose()
    sawCancel = outcome.cancelled
  })
  try {
    const proc = runtime.spawn("/usr/bin/reset", [], { cwd: "/" })
    await accepted
    await proc.signal(Signal.SIGINT)
    const result = await proc.result
    expect(result.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 130 })
    expect(sawCancel).toBe(true)
  } finally {
    await server.close()
  }
}

describe("hostctl WASI integration", () => {
  test("fails cleanly with non-zero exit when /run/waffle-host.sock is absent", async () => {
    await withHostctlRuntime(async (runtime) => {
      const run = await runtime.run("/usr/bin/status", [], { cwd: "/" })
      expect(run.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 1 })
      expect(DECODER.decode(run.stdout.bytes)).toBe("")
      expect(DECODER.decode(run.stderr.bytes)).toContain(
        "status: host control socket unavailable (/run/waffle-host.sock)",
      )
    })
  })

  test("streams stdout/stderr, preserves exit codes, and dispatches pkg/status/save/reset/hostctl", () =>
    withHostctlRuntime(runDispatchTest))

  test("forwards SIGINT cancellation and revokes pending host confirmation", () =>
    withHostctlRuntime(runSigintCancelTest))
})
