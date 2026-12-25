import assert from "node:assert/strict"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"
import { teeCases, type TeeCase } from "../fixtures/tee-cases.ts"
import { observeNativeTee, verifyGnuTee } from "../scripts/tee-oracle.ts"
import {
  closed,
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

async function fixture(session: FamilyAcceptanceSession, item: TeeCase) {
  const expected = observeNativeTee(item)
  await session.filesystem.remove("/work")
  await session.filesystem.mkdirp("/work")
  for (const [name, content] of Object.entries(item.files))
    await session.filesystem.writeFile(`/work/${name}`, content)
  if (item.denied) await session.filesystem.chmod(`/work/${item.denied}`, 0o400)
  const launched = request(item.input, item.args, item.closedStdout ? closed(STDOUT) : [])
  try {
    const actual = await deadline(session.exec(launched))
    assert.equal(
      actual.exit.status,
      expected.status,
      `${item.name}: ${decoder.decode(actual.stderr)}`,
    )
    if (item.metadata) assert.match(decoder.decode(actual.stdout), /tee/)
    else assert.deepEqual(actual.stdout, new Uint8Array(expected.stdout), item.name)
    assert.equal(actual.stderr.length > 0, expected.stderr.length > 0, item.name)
    for (const [name, bytes] of Object.entries(expected.files))
      await compareFixtureFile(session, item, name, bytes)
    console.log(
      `GNU tee fixture: ${item.name}; status ${expected.status}; comparison ${item.comparison}`,
    )
  } finally {
    if (item.denied) await session.filesystem.chmod(`/work/${item.denied}`, 0o600)
  }
}

async function compareFixtureFile(
  session: FamilyAcceptanceSession,
  item: TeeCase,
  name: string,
  bytes: Uint8Array | null,
) {
  if (item.comparison === "gnu") return compareFile(session, name, bytes, item.name)
  assert.ok(bytes)
  assert.equal(bytes.length, 0, "GNU exit mode stops before the later output")
  await compareFile(
    session,
    name,
    item.input,
    "Pinned upstream finishes the current read slice before exit",
  )
}

async function compareFile(
  session: FamilyAcceptanceSession,
  name: string,
  bytes: Uint8Array | null,
  label: string,
) {
  if (bytes === null) {
    assert.equal(await session.filesystem.lookup(`/work/${name}`), undefined, label)
    return
  }
  assert.deepEqual(
    await session.filesystem.readFile(`/work/${name}`),
    new Uint8Array(bytes),
    `${label}: ${name}`,
  )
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

async function selected(session: FamilyAcceptanceSession, fetches: string[]) {
  const handle = session.runtime.programs.get("tee")
  assert.ok(handle)
  assert.deepEqual(
    session.runtime.programs.status().map((entry) => entry.name),
    ["tee"],
  )
  assert.equal(session.runtime.programs.get("/bin/tee"), handle)
  assert.equal(session.runtime.programs.get("/usr/bin/tee"), handle)
  assert.equal(handle.state.kind, "registered")
  assert.equal(fetches.length, 0)
  assert.equal(await session.filesystem.lookup("/usr/bin/echo"), undefined)
  await session.filesystem.mkdirp("/work")
  for (const item of teeCases) await fixture(session, item)
  await streaming(session)
  await brokenPipe(session)
  await cancellation(session, false)
  await cancellation(session, true)
  assert.equal(handle.state.kind, "loaded")
  assert.equal(fetches.length, 1)
  assert.ok(fetches[0]?.endsWith("/tee.wasm"))
  await handle.remove()
  assert.equal(handle.state.kind, "removed")
  assert.equal(session.runtime.programs.get("tee"), undefined)
  assert.equal(await session.filesystem.lookup("/usr/bin/tee"), undefined)
  assert.equal(await session.filesystem.lookup("/bin/tee"), undefined)
}

test("pinned tee streams through actual Waffle workers, matches GNU fixtures, and releases aliases and canceled jobs", async () => {
  verifyGnuTee()
  const coreutils = loadCoreutilsPrograms({ only: ["tee"] })
  const selection = coreutils.pick("tee", "/bin/tee", "/usr/bin/tee")
  assert.equal(selection.programs.length, 1)
  assert.equal(
    selection.programs[0],
    coreutils.programs.find((program) => program.path === "/usr/bin/tee"),
  )
  const fetches: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = new Proxy(original, {
    apply(target, receiver, args) {
      fetches.push(String(args[0]))
      return Reflect.apply(target, receiver, args)
    },
  })
  const runtime = createRuntime({
    programs: { onDemand: [selection] },
  })
  try {
    await runtime.programs.ready
    await runFamilyAcceptance({
      runtime,
      packages: [],
      launcher: launcherPackage(),
      cases: [
        { name: "selected tee", family: "coreutils", run: (session) => selected(session, fetches) },
      ],
    })
  } finally {
    await runtime.dispose()
    globalThis.fetch = original
  }
  assert.equal(runtime.disposed, true)
}, 60_000)
