import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CODEX_HOSTS } from "../network.ts"
import { supportsParentDeath } from "../server/start.ts"
import { startRelay } from "../server/index.ts"

const origin = "https://example.invalid:8443"
const folder = () => mkdtempSync(join(tmpdir(), "relay-test-"))
const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

function fixture(mode = "ready") {
  const directory = folder()
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const executable = join(directory, mode + ".ts")
  const code = readFileSync(join(import.meta.dirname, "relay-fixture.ts"), "utf8")
  writeFileSync(executable, "#!" + process.execPath + "\n" + code, { mode: 0o700 })
  const record = executable + ".json"
  return { executable, record, read: () => JSON.parse(readFileSync(record, "utf8")) }
}

async function start(executable: string) {
  const relay = await startRelay({ executable, origin })
  cleanup.push(relay.dispose)
  return relay
}

function token(relay: Awaited<ReturnType<typeof startRelay>>, source = origin) {
  const request = new Request("http://127.0.0.1/token", {
    method: "POST",
    headers: { origin: source, "x-forwarded-host": new URL(source).host },
  })
  return relay.handle(request, { upgrade: () => false })
}
function listening(port: number) {
  return fetch("http://127.0.0.1:" + port + "/readyz", { keepalive: false }).then(
    (answer) => answer.ok,
    () => false,
  )
}

test("starts on a private port, checks readiness and refuses another origin", async () => {
  const child = fixture()
  const relay = await start(child.executable)
  const record = child.read()
  expect(record).toMatchObject({
    safe: true,
    private: true,
    listen: { host: "127.0.0.1", port: 0 },
    port: relay.port,
    checked: true,
  })
  expect(record.destinations).toEqual(CODEX_HOSTS.map((host) => ({ host, port: 443 })))
  expect(existsSync(record.dir)).toBe(false)
  expect((await token(relay))?.status).toBe(200)
  expect((await token(relay, "https://example.invalid"))?.status).toBe(403)
  const closing = relay.dispose()
  expect(relay.dispose()).toBe(closing)
  await closing
  expect((await relay.exited).expected).toBe(true)
  expect(await listening(relay.port)).toBe(false)
  expect((await token(relay))?.status).toBe(503)
  await relay.dispose()
})

test("one relay exiting leaves another running", async () => {
  const [first, second] = await Promise.all([
    start(fixture().executable),
    start(fixture().executable),
  ])
  expect(first.port).not.toBe(second.port)
  const one = await (await token(first))!.text()
  const two = await (await token(second))!.text()
  expect(one !== two).toBe(true)
  await fetch("http://127.0.0.1:" + first.port + "/end").catch(() => {})
  expect(await first.exited).toEqual({ code: 7, expected: false })
  expect((await token(first))?.status).toBe(503)
  expect(await listening(second.port)).toBe(true)
  await first.dispose()
  expect((await token(second))?.status).toBe(200)
})

test("failed readiness and premature exit leave no config or process", async () => {
  for (const mode of ["exit", "refuse"]) {
    const child = fixture(mode)
    const reason =
      mode === "exit" ? "waiting for the ready event (exit code 1)" : "checking /readyz (exit code"
    await expect(start(child.executable)).rejects.toThrow(reason)
    const { port, dir, pid } = child.read()
    expect(existsSync(dir)).toBe(false)
    expect(() => process.kill(pid, 0)).toThrow()
    if (port) expect(await listening(port)).toBe(false)
  }
})

test("cancelling startup reaps a child that never reported ready", async () => {
  const child = fixture("silent")
  const abort = new AbortController()
  const launch = startRelay({ executable: child.executable, origin, signal: abort.signal })
  while (!existsSync(child.record)) await Bun.sleep(10)
  abort.abort()
  await expect(launch).rejects.toThrow("cancelled while waiting for the ready event")
  const { port, dir } = child.read()
  expect(existsSync(dir)).toBe(false)
  expect(await listening(port)).toBe(false)
})

test("the owner gives a canonical origin and a working executable", async () => {
  const child = fixture()
  await expect(startRelay({ origin: origin + "/", executable: child.executable })).rejects.toThrow(
    "origin",
  )
  expect(existsSync(child.record)).toBe(false)
  await expect(start(child.executable + ".missing")).rejects.toThrow("launching the executable")
})

test("parent death requires the option, not just an installed command", () => {
  expect(supportsParentDeath("/bin/echo")).toBe(false)
})

test("an uncooperative relay is killed after the stop deadline", async () => {
  const relay = await start(fixture("stubborn").executable)
  await relay.dispose()
  expect(await relay.exited).toEqual({ expected: true, code: 137 })
  expect(await listening(relay.port)).toBe(false)
}, 20000)

async function ownerExit(signal: "SIGINT" | "SIGTERM" | "SIGKILL") {
  const child = fixture()
  const owner = Bun.spawn(
    [process.execPath, join(import.meta.dirname, "relay-owner.ts"), child.executable],
    { stdout: "pipe", stderr: "ignore" },
  )
  try {
    const { done } = await owner.stdout.getReader().read()
    expect(done).toBe(false)
    const { port } = child.read()
    expect(await listening(port)).toBe(true)
    owner.kill(signal)
    await owner.exited
    const deadline = performance.now() + 5000
    while (await listening(port)) {
      if (performance.now() >= deadline) throw new Error("Relay outlived its owner")
      await Bun.sleep(20)
    }
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill()
    await owner.exited
    if (existsSync(child.record)) {
      const { port } = child.read()
      if (await listening(port)) await fetch("http://127.0.0.1:" + port + "/end").catch(() => {})
    }
  }
}

test("the server can stop its relay on SIGINT and SIGTERM", async () => {
  await ownerExit("SIGINT")
  await ownerExit("SIGTERM")
}, 30000)

test.if(supportsParentDeath("/usr/bin/setpriv"))(
  "Linux kills the relay when the owner dies",
  async () => {
    await ownerExit("SIGKILL")
  },
  30000,
)
