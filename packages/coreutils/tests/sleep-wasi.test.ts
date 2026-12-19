import assert from "node:assert/strict"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { Signal, type ProcessSignal } from "@waffle-os/runtime/adapter/host"
import type { ProgramPackage } from "@waffle-os/runtime/programs"
import { RUNTIME_WORKER, runtimeWorkerUrl } from "../../../tools/family-runtime-helpers.ts"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"
import { sleepCases } from "../fixtures/sleep-cases.ts"
import {
  runFamilyAcceptance,
  type FamilyAcceptanceSession,
  type LaunchRequest,
} from "../../../tools/family-acceptance.ts"

const decoder = new TextDecoder()
/** What a shell reports for a program that a signal ended. */
const SIGNAL_STATUS_BASE = 128
const MICROSECONDS_PER_MS = 1_000
/** Keeps most of the program's own start out of the measured window. */
const STARTUP_SETTLE_MS = 500
const IDLE_WINDOW_MS = 2_000
/** A sleep that polled without blocking would use about one core. */
const MAX_IDLE_CPU_SHARE = 0.5

function request(args: string[], executable = "/usr/bin/sleep"): LaunchRequest {
  return {
    executable,
    argv: ["sleep"].concat(args),
    cwd: "/",
    env: { PATH: "/usr/bin:/bin", PWD: "/", LC_ALL: "C", LANG: "C" },
    fds: [0, 1, 2].map((fd) => ({ child: fd, parent: fd })),
  }
}

async function boundedExit(running: Awaited<ReturnType<FamilyAcceptanceSession["spawn"]>>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      running.exit,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("sleep exit deadline exceeded")), 5_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function cancellation(
  session: FamilyAcceptanceSession,
  duration: string,
  signal: ProcessSignal,
) {
  const running = await session.spawn(request([duration], "/bin/sleep"))
  const early = await Promise.race([running.exit, Bun.sleep(150)])
  assert.equal(early, undefined, "long sleep returned before the signal")
  await running.kill(signal)
  const exit = await boundedExit(running)
  assert.equal(exit.status, SIGNAL_STATUS_BASE + signal, JSON.stringify(exit))
}

/** The CPU this whole process uses, every Worker included, while a program sleeps: a share of one core. */
async function idleCpuShare(session: FamilyAcceptanceSession): Promise<number> {
  const running = await session.spawn(request(["30"]))
  await Bun.sleep(STARTUP_SETTLE_MS)
  const cpuBefore = process.cpuUsage()
  const before = performance.now()
  const early = await Promise.race([running.exit, Bun.sleep(IDLE_WINDOW_MS)])
  const elapsed = performance.now() - before
  const cpu = process.cpuUsage(cpuBefore)
  assert.equal(early, undefined, "sleep ended while its CPU use was measured")
  await running.kill(Signal.SIGTERM)
  await boundedExit(running)
  return (cpu.user + cpu.system) / MICROSECONDS_PER_MS / elapsed
}

async function selectedSleep(session: FamilyAcceptanceSession, fetches: string[]) {
  const runtime = session.runtime
  const handle = runtime.programs.get("sleep")
  assert.ok(handle)
  assert.deepEqual(
    runtime.programs.status().map((entry) => entry.name),
    ["sleep"],
  )
  assert.equal(runtime.programs.get("/bin/sleep"), handle)
  assert.equal(handle.state.kind, "registered")
  assert.equal(fetches.length, 0, "registration eagerly fetched sleep")
  assert.equal(await runtime.filesystem.lookup("/usr/bin/date"), undefined)
  const first = await session.exec(request(["0"], "/bin/sleep"))
  assert.equal(first.exit.status, 0)
  assert.equal(first.stdout.length, 0)
  assert.equal(first.stderr.length, 0)
  assert.equal(handle.state.kind, "loaded")
  assert.equal(fetches.length, 1)
  assert.ok(fetches[0]?.endsWith("/sleep.wasm"))
  for (const fixture of sleepCases) {
    const result = await session.exec(request(fixture.args))
    assert.equal(result.exit.status, fixture.status, fixture.name)
    if (fixture.kind === "metadata") continue
    assert.equal(result.stdout.length, 0, fixture.name)
    assert.equal(result.stderr.length > 0, fixture.kind === "error", fixture.name)
    if (fixture.message === undefined) continue
    const stderr = decoder.decode(result.stderr)
    assert.ok(stderr.startsWith(fixture.message), `${fixture.name}: ${stderr}`)
  }
  // A broad lower bound detects an immediate-return stub without scoring host speed.
  const before = performance.now()
  const waited = await session.exec(request(["0.05", "0.05s", "0.001m"]))
  const elapsed = performance.now() - before
  assert.equal(waited.exit.status, 0)
  assert.ok(elapsed >= 140, `summed 160 ms wait returned in ${elapsed} ms`)
  await cancellation(session, "30", Signal.SIGINT)
  await cancellation(session, "30", Signal.SIGTERM)
  await cancellation(session, "inf", Signal.SIGINT)
  const cpuShare = await idleCpuShare(session)
  assert.ok(cpuShare < MAX_IDLE_CPU_SHARE, `a sleeping program used ${cpuShare} of a core`)
  const after = await session.exec(request(["0"]))
  assert.equal(after.exit.status, 0, "interruption poisoned the next launch")
  assert.equal(fetches.length, 1, "aliases reloaded sleep")
  const supervisor = await (await runtime.processes()).ready()
  const liveChildren = Array.from(supervisor.table.values()).filter(
    (entry) => entry.image.request !== null,
  ).length
  assert.equal(liveChildren, 0, "sleep left a live child")
  assert.deepEqual(session.descriptors.inheritable(), [0, 1, 2])
  await handle.remove()
  assert.equal(handle.state.kind, "removed")
  assert.equal(runtime.programs.get("sleep"), undefined)
  assert.equal(await runtime.filesystem.lookup("/usr/bin/sleep"), undefined)
  assert.equal(await runtime.filesystem.lookup("/bin/sleep"), undefined)
  console.log(
    JSON.stringify({
      scope: "Waffle runtime acceptance",
      fixtureCases: sleepCases.length,
      summedWaitMilliseconds: elapsed,
      cancellations: 4,
      idleCpuShare: cpuShare,
      sourceFetches: fetches.length,
      liveChildren,
      inheritedDescriptors: session.descriptors.inheritable(),
      removedPaths: ["/usr/bin/sleep", "/bin/sleep"],
    }),
  )
}

test("real sleep guest waits, cancels, shares one lazy source, and removes both paths", async () => {
  const coreutils = loadCoreutilsPrograms({ only: ["sleep"] })
  const selection = coreutils.pick("sleep", "/bin/sleep")
  assert.equal(selection.programs.length, 1)
  assert.equal(
    selection.programs[0],
    coreutils.programs.find((program) => program.path === "/usr/bin/sleep"),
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
    workers: { fs: runtimeWorkerUrl(RUNTIME_WORKER.FS) },
    filesystem: {
      storage: "memory",
    },
    programs: { onDemand: [selection] },
  })
  const empty: ProgramPackage = { name: "empty-sleep-session", programs: [] }
  try {
    await runtime.programs.ready
    await runFamilyAcceptance({
      runtime,
      workerUrl: runtimeWorkerUrl(RUNTIME_WORKER.PREVIEW1),
      assets: { coreutils: empty, findutils: empty, grep: empty, sed: empty, ripgrep: empty },
      cases: [
        {
          name: "selected sleep",
          family: "coreutils",
          run: (session) => selectedSleep(session, fetches),
        },
      ],
    })
  } finally {
    await runtime.dispose()
    globalThis.fetch = original
  }
  assert.equal(runtime.disposed, true)
}, 60_000)
