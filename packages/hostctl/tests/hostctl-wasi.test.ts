import assert from "node:assert/strict"
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { readFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import {
  PIPE_IS_FULL,
  RedirectKind,
  Signal,
  type Redirect,
} from "../../../tools/acceptance/launch.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import { withProgramAcceptance, type RunningProgram } from "../../../tools/acceptance/session.ts"
import {
  defineProgramPackage,
  installPrograms,
  type PreparedReceipt,
} from "@waffle-os/runtime/programs"
import artifacts from "../package-artifacts.json" with { type: "json" }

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

const STDOUT = 1
const STREAM_CHUNK_BYTES = 4096
/** Four times what a pipe holds. */
const STREAM_CHUNK_COUNT = 64
const OUTPUT_POLL_MS = 5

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
      readonly count?: number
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
  const [program] = artifacts.programs
  assert.ok(program)
  return defineProgramPackage({
    name: "hostctl",
    programs: [
      {
        path: program.path,
        aliases: program.aliases,
        prepared,
        source: async () => bytes,
      },
    ],
  })
}

async function withHostctlRuntime(body: (runtime: Runtime) => Promise<void>): Promise<void> {
  const runtime = createRuntime()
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
    let rest = ENCODER.encode(`${JSON.stringify(frame)}\n`)
    // A send takes only what there is room for.
    while (rest.length > 0) {
      const { errno, count = 0 } = await callPort({ op: LOCAL_OP.SEND, client, data: rest })
      if (errno !== 0) throw new Error(`The host's send failed with errno ${errno}`)
      rest = rest.subarray(count)
    }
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

async function runDesktopTest(runtime: Runtime): Promise<void> {
  const help = await runtime.run("/usr/bin/hostctl", ["--help"], { cwd: "/" })
  const names = artifacts.programs[0]!.aliases.map((path) => basename(path))
  expect(DECODER.decode(help.stdout.bytes)).toContain(names.join("|"))

  const cwd = "/home/user/Work notes"
  await runtime.filesystem.mkdirp(cwd)
  const server = await startMockHostServer(runtime, async ({ sendFrame }) => {
    await sendFrame({ type: "exit", code: 0 })
  })
  const cases = [
    { cmd: "waffle", argv: ["--help"] },
    { cmd: "open", argv: ["-n", "-a", "Files", "."] },
    { cmd: "xdg-open", argv: ['./Friday "notes".txt'] },
  ]
  try {
    for (const { cmd, argv } of cases) {
      const run = await runtime.run(`/usr/bin/${cmd}`, argv, { cwd })
      expect(run.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 0 })
    }
    expect(server.requests.map(({ cmd, argv, cwd }) => ({ cmd, argv, cwd }))).toEqual(
      cases.map((entry) => ({ ...entry, cwd })),
    )
  } finally {
    await server.close()
  }
}

async function runSigintCancelTest(runtime: Runtime): Promise<void> {
  // The host may read the cancel only after the program has ended.
  const cancelled = Promise.withResolvers<boolean>()
  let resolveAccepted!: () => void
  const accepted = new Promise<void>((resolve) => {
    resolveAccepted = resolve
  })
  const server = await startMockHostServer(runtime, async ({ waitForCancelOrClose }) => {
    resolveAccepted()
    const outcome = await waitForCancelOrClose()
    cancelled.resolve(outcome.cancelled)
  })
  try {
    const proc = runtime.spawn("/usr/bin/reset", [], { cwd: "/" })
    await accepted
    await proc.signal(Signal.SIGINT)
    const result = await proc.result
    expect(result.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 130 })
    expect(await cancelled.promise).toBe(true)
  } finally {
    await server.close()
  }
}

/** Runs `body` while `pkg list` writes to another pipe than the test's own. */
function withPkgList(
  runtime: Runtime,
  redirects: readonly Redirect[],
  body: (pkg: RunningProgram) => Promise<void>,
): Promise<void> {
  const options = { runtime, packages: [], launcher: launcherPackage() }
  return withProgramAcceptance(options, (session) =>
    body(
      session.spawn({
        executable: "/usr/bin/pkg",
        argv: ["pkg", "list"],
        cwd: "/",
        env: { PATH: "/usr/bin:/bin", PWD: "/" },
        redirects,
      }),
    ),
  )
}

async function runBrokenStdoutPipeTest(runtime: Runtime): Promise<void> {
  // The host may read the cancel only after the program has ended.
  const cancelled = Promise.withResolvers<boolean>()
  const server = await startMockHostServer(runtime, async ({ sendFrame, waitForCancelOrClose }) => {
    await sendFrame({ type: "stdout", data: "pkg-line-1\npkg-line-2\n" })
    const outcome = await waitForCancelOrClose()
    cancelled.resolve(outcome.cancelled)
  })
  try {
    const broken = [{ kind: RedirectKind.BROKEN_PIPE, fd: STDOUT }]
    await withPkgList(runtime, broken, async (pkg) => {
      expect(await pkg.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 141 })
      expect(await cancelled.promise).toBe(true)
    })
  } finally {
    await server.close()
  }
}

async function stdoutIsFull(pkg: RunningProgram): Promise<void> {
  const stderr = () => DECODER.decode(pkg.output().stderr)
  let ended = false
  const onEnd = () => {
    ended = true
  }
  pkg.exit.then(onEnd, onEnd)
  // A part of the message may come first.
  while (!ended && stderr() !== PIPE_IS_FULL && PIPE_IS_FULL.startsWith(stderr())) {
    await Bun.sleep(OUTPUT_POLL_MS)
  }
  assert.equal(stderr(), PIPE_IS_FULL, `pkg did not fill its stdout. Its stderr:\n${stderr()}`)
}

async function runBlockedStdoutSigintTest(runtime: Runtime): Promise<void> {
  // The host may read the cancel only after the program has ended.
  const cancelled = Promise.withResolvers<boolean>()
  const payload = "x".repeat(STREAM_CHUNK_BYTES)
  const server = await startMockHostServer(runtime, async ({ sendFrame, waitForCancelOrClose }) => {
    const cancelPromise = waitForCancelOrClose()
    const stream = async () => {
      for (let i = 0; i < STREAM_CHUNK_COUNT; i += 1) {
        await sendFrame({ type: "stdout", data: payload })
      }
      await sendFrame({ type: "exit", code: 0 })
    }
    // The program ends in the middle of a send, maybe before the host reads the cancel.
    const streamed = stream().catch(() => {})
    const outcome = await cancelPromise
    cancelled.resolve(outcome.cancelled)
    await streamed
  })
  try {
    // Its pipe holds less than the host sends, so it cannot reach the host's exit frame.
    const unread = [
      { kind: RedirectKind.UNREAD_PIPE, fd: STDOUT },
      { kind: RedirectKind.REPORT_FULL, fd: STDOUT },
    ]
    await withPkgList(runtime, unread, async (pkg) => {
      await stdoutIsFull(pkg)
      await pkg.signal(Signal.SIGINT)
      const { kind, code } = await pkg.exit
      const stderr = DECODER.decode(pkg.output().stderr)
      expect({ kind, code, stderr }).toEqual({
        kind: EXIT_KIND.EXITED,
        code: 130,
        stderr: PIPE_IS_FULL,
      })
      expect(await cancelled.promise).toBe(true)
    })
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

  test("forwards desktop aliases, help, quoted arguments and working directory", () =>
    withHostctlRuntime(runDesktopTest))

  test("forwards SIGINT cancellation and revokes pending host confirmation", () =>
    withHostctlRuntime(runSigintCancelTest))

  test("handles closed stdout pipe cleanly without trapping on SIGPIPE", () =>
    withHostctlRuntime(runBrokenStdoutPipeTest))

  test("interrupts blocked stdout stream promptly on SIGINT with cancel and exit 130", () =>
    withHostctlRuntime(runBlockedStdoutSigintTest))
})
