import assert from "node:assert/strict"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"
import {
  RedirectKind,
  Signal,
  type LaunchRequest,
  type Redirect,
} from "../../../tools/acceptance/launch.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import {
  openInput,
  runFamilyAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"

const decoder = new TextDecoder()
const STDOUT = 1
const PIPE_BYTES = 64 * 1024
/** A write that has waited this long found a full pipe. */
const STALL_MS = 500
type OpenInput = ReturnType<typeof openInput>

function request(
  stdin: LaunchRequest["stdin"],
  args: readonly string[],
  redirects: readonly Redirect[] = [],
): LaunchRequest {
  return {
    executable: "/bin/tee",
    argv: ["tee"].concat(args),
    cwd: "/work",
    env: { PATH: "/usr/bin:/bin", PWD: "/work", LC_ALL: "C", LANG: "C" },
    stdin,
    redirects,
  }
}

async function deadline<T>(promise: Promise<T>, milliseconds = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("tee deadline exceeded")), milliseconds)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function streaming(session: FamilyAcceptanceSession) {
  const input = openInput()
  const running = session.spawn(request(input.stdin, ["stream"]))
  let exited = false
  void running.exit.then(() => {
    exited = true
  })
  for (const text of ["first chunk\n", "second chunk\n", "third chunk\n"]) {
    await input.write(text)
    await running.waitForOutput(text)
    assert.equal(exited, false, "tee waited for EOF or exited before the producer closed")
  }
  await input.close()
  assert.equal((await deadline(running.exit)).status, 0)
  assert.equal(
    decoder.decode(await session.filesystem.readFile("/work/stream")),
    "first chunk\nsecond chunk\nthird chunk\n",
  )
}

async function brokenPipe(session: FamilyAcceptanceSession) {
  const input = "after broken pipe\n"
  for (const [args, status, diagnostic, output] of [
    [["survivor"], 141, false, ""],
    [["-p", "survivor"], 0, false, input],
    [["--output-error=warn", "survivor"], 1, true, input],
    [["--output-error=warn-nopipe", "survivor"], 0, false, input],
  ] as const) {
    const unheard: Redirect = { kind: RedirectKind.BROKEN_PIPE, fd: STDOUT }
    const actual = await deadline(session.exec(request(input, args, [unheard])))
    assert.equal(actual.exit.status, status)
    assert.equal(actual.stderr.length > 0, diagnostic)
    assert.equal(decoder.decode(await session.filesystem.readFile("/work/survivor")), output)
  }
}

async function interrupt(session: FamilyAcceptanceSession) {
  const input = openInput()
  const running = session.spawn(request(input.stdin, ["-i", "kept"]))
  await input.write("before\n")
  await running.waitForOutput("before\n")
  await running.signal(Signal.SIGINT)
  await input.write("after\n")
  await input.close()
  assert.equal((await deadline(running.exit)).status, 0)
  assert.equal(decoder.decode(await session.filesystem.readFile("/work/kept")), "before\nafter\n")

  const plain = openInput()
  const ended = session.spawn(request(plain.stdin, ["ended"]))
  await plain.write("before\n")
  await ended.waitForOutput("before\n")
  await ended.signal(Signal.SIGINT)
  assert.deepEqual(await deadline(ended.exit), {
    kind: "signaled",
    code: Signal.SIGINT,
    status: 130,
  })
}

/** Writes until the pipes on both sides of tee are full. */
async function fillUntilBackpressure(session: FamilyAcceptanceSession, input: OpenInput) {
  const chunk = new Uint8Array(PIPE_BYTES).fill(65)
  let taken = 0
  for (;;) {
    const written = input.write(chunk).then(() => true)
    // It is still pending when the program ends, which gives up the stream.
    written.catch(() => undefined)
    if (!(await Promise.race([written, Bun.sleep(STALL_MS).then(() => false)]))) break
    taken += chunk.length
  }
  assert.ok(taken >= 2 * chunk.length, `tee took only ${taken} bytes`)
  const copied = (await session.filesystem.readFile("/work/canceled"))?.length ?? 0
  assert.ok(copied >= chunk.length && copied < taken, `tee copied ${copied} of ${taken} bytes`)
}

async function cancellation(session: FamilyAcceptanceSession, backpressure: boolean) {
  const input = openInput()
  const stdout: Redirect[] = backpressure ? [{ kind: RedirectKind.UNREAD_PIPE, fd: STDOUT }] : []
  // tee ignores the interrupt signal with -i, so SIGTERM ends it.
  const running = session.spawn(request(input.stdin, ["-i", "canceled"], stdout))
  if (backpressure) {
    await fillUntilBackpressure(session, input)
  } else {
    await input.write("before cancellation\n")
    await running.waitForOutput("before cancellation\n")
  }
  await running.signal(Signal.SIGTERM)
  const exit = await deadline(running.exit)
  assert.deepEqual(exit, { kind: "signaled", code: Signal.SIGTERM, status: 143 })
  console.log(`Canceled tee with ${backpressure ? "output backpressure" : "open stdin"}`)
}

async function selected(session: FamilyAcceptanceSession) {
  const handle = session.runtime.programs.get("tee")
  assert.ok(handle)
  assert.deepEqual(
    session.runtime.programs.status().map((entry) => entry.name),
    ["tee"],
  )
  assert.equal(session.runtime.programs.get("/bin/tee"), handle)
  assert.equal(session.runtime.programs.get("/usr/bin/tee"), handle)
  assert.equal(handle.state.kind, "registered")
  assert.equal(await session.filesystem.lookup("/usr/bin/echo"), undefined)
  await session.filesystem.mkdirp("/work")
  await streaming(session)
  await brokenPipe(session)
  await interrupt(session)
  await cancellation(session, false)
  await cancellation(session, true)
  assert.equal(handle.state.kind, "loaded")
  await handle.remove()
  assert.equal(handle.state.kind, "removed")
  assert.equal(session.runtime.programs.get("tee"), undefined)
  assert.equal(await session.filesystem.lookup("/usr/bin/tee"), undefined)
  assert.equal(await session.filesystem.lookup("/bin/tee"), undefined)
}

test("tee writes as it reads, goes on after a broken pipe when asked, and ends on signals", async () => {
  const coreutils = loadCoreutilsPrograms({ only: ["tee"] })
  const selection = coreutils.pick("tee", "/bin/tee", "/usr/bin/tee")
  assert.equal(selection.programs.length, 1)
  assert.equal(
    selection.programs[0],
    coreutils.programs.find((program) => program.path === "/usr/bin/tee"),
  )
  const runtime = createRuntime({
    programs: { onDemand: [selection] },
  })
  try {
    await runtime.programs.ready
    await runFamilyAcceptance({
      runtime,
      packages: [],
      launcher: launcherPackage(),
      cases: [{ name: "selected tee", family: "coreutils", run: selected }],
    })
  } finally {
    await runtime.dispose()
  }
  assert.equal(runtime.disposed, true)
}, 60_000)
