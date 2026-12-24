import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BUN_ALLOCATOR_CRASH_BUN_VERSION } from "./bun-allocator-crash.ts"
import type { FamilyBundleGateResult } from "../../tools/family-bundle.ts"
import type { GateCommand } from "../build-family-specs.ts"
import { runGate, singleBunTestFile, type GateRunnerOptions } from "./run-gate.ts"

const FIXTURES = join(import.meta.dirname, "fixtures")
const TEST_FILE = "tests/git-threaded-foreground-wasi.test.ts"
const SCRIPT = "test:wasi:threaded-foreground"

// A `bun test` file that replays a captured Bun crash banner and exits with the given status
// for its first FAKE_FAILURES runs, then passes. Every run is counted in FAKE_COUNTER.
const FAKE_TEST = `import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { test } from "bun:test"
test("fake gate", () => {
  const counter = process.env.FAKE_COUNTER!
  const runs = (existsSync(counter) ? readFileSync(counter, "utf8").length : 0) + 1
  appendFileSync(counter, "x")
  if (runs > Number(process.env.FAKE_FAILURES)) return
  process.stderr.write(readFileSync(process.env.FAKE_OUTPUT!, "utf8"))
  const retryStatus = process.env.FAKE_RETRY_STATUS
  process.exit(Number(runs > 1 && retryStatus ? retryStatus : process.env.FAKE_STATUS))
})
`

const scratchDirs: string[] = []
setDefaultTimeout(120_000)

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface FakeGate {
  readonly step: GateCommand
  readonly runs: () => number
  readonly summary: string
}

function fakeGate(options: {
  readonly output: string
  readonly status: number
  readonly failures: number
  readonly retryStatus?: number
  readonly script?: string
}): FakeGate {
  const dir = mkdtempSync(join(tmpdir(), "run-gate-"))
  scratchDirs.push(dir)
  mkdirSync(join(dir, "tests"))
  writeFileSync(join(dir, TEST_FILE), FAKE_TEST)
  writeFileSync(join(dir, "output.txt"), options.output)
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ scripts: { [SCRIPT]: options.script ?? `bun test ${TEST_FILE}` } }),
  )
  const counter = join(dir, "runs")
  return {
    step: {
      name: "git-wasi:test:wasi:threaded-foreground",
      command: "bun",
      args: ["run", SCRIPT],
      cwd: dir,
      env: {
        FAKE_COUNTER: counter,
        FAKE_OUTPUT: join(dir, "output.txt"),
        FAKE_STATUS: String(options.status),
        FAKE_RETRY_STATUS: options.retryStatus === undefined ? "" : String(options.retryStatus),
        FAKE_FAILURES: String(options.failures),
      },
    },
    runs: () => (existsSync(counter) ? readFileSync(counter, "utf8").length : 0),
    summary: join(dir, "summary.md"),
  }
}

/** Only a hang reaches this; it is far above what any of these commands take. */
const HANG_CAP_MS = 60_000

/** A gate whose shell command writes the process ID of something it started to `pid`. */
function shellGate(command: string, hangCapMs: number): FakeGate {
  const gate = fakeGate({ output: "", status: 0, failures: 0 })
  return { ...gate, step: { ...gate.step, command: "sh", args: ["-c", command], hangCapMs } }
}

/** A gate with a child in another process group, which it stops when it is asked to stop itself. */
function detachedChildGate(hangCapMs: number): FakeGate {
  const gate = fakeGate({ output: "", status: 0, failures: 0 })
  const script = `const { spawn } = require("node:child_process")
const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" })
const stop = () => {
  process.kill(-child.pid, "SIGKILL")
  process.exit(1)
}
process.on("SIGINT", stop)
process.on("SIGTERM", stop)
require("node:fs").writeFileSync("pid", child.pid + "\\n")`
  return { ...gate, step: { ...gate.step, args: ["-e", script], hangCapMs } }
}

/** Runs gates at once in another process, stops it, and returns the signal that ended it. */
async function stopRunner(
  gates: readonly FakeGate[],
  signal: NodeJS.Signals,
): Promise<Bun.Subprocess["signalCode"]> {
  const module = JSON.stringify(join(import.meta.dirname, "run-gate.ts"))
  const script = `const { runGate } = await import(${module})
const steps = ${JSON.stringify(gates.map(({ step }) => step))}
await Promise.all(steps.map((step) => runGate(step, [])))`
  // SIGQUIT dumps core by default, and a limit of one byte turns that off.
  const parent = Bun.spawn(["prlimit", "--core=1", process.execPath, "-e", script], {
    stdout: "ignore",
  })
  await until(() => gates.every((gate) => recordedPid(gate) !== undefined))
  parent.kill(signal)
  await parent.exited
  return parent.signalCode
}

function recordedPid({ step }: FakeGate): number | undefined {
  const path = join(step.cwd, "pid")
  const text = existsSync(path) ? readFileSync(path, "utf8") : ""
  return text.endsWith("\n") ? Number(text) : undefined
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + HANG_CAP_MS
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("The condition never held")
    await Bun.sleep(10)
  }
}

/** Whether a process runs. One that was killed can stay a zombie until it is reaped. */
function runs(pid: number): boolean {
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))
  } catch (error) {
    // Reaping before open gives ENOENT, and reaping between open and read gives ESRCH.
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ESRCH") return false
    throw error
  }
}

async function expectGone(gate: FakeGate): Promise<void> {
  const pid = recordedPid(gate)
  if (pid === undefined) throw new Error("The command wrote no process ID")
  await until(() => !runs(pid))
}

function runner(
  gate: FakeGate,
  logs: string[],
  bunVersion = BUN_ALLOCATOR_CRASH_BUN_VERSION,
): GateRunnerOptions {
  return {
    runningBunVersion: bunVersion,
    summaryPath: gate.summary,
    log: (line) => logs.push(line),
    mirrorOutput: false,
    labelOutput: false,
  }
}

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8")
}

describe("runGate", () => {
  test("retries a single test file once after a Bun 1.4.4 allocator crash", async () => {
    const gate = fakeGate({ output: fixture("allocator-malloc-ci.txt"), status: 139, failures: 1 })
    const gates: FamilyBundleGateResult[] = []
    const logs: string[] = []
    await runGate(gate.step, gates, runner(gate, logs))
    expect(gate.runs()).toBe(2)
    expect(gates).toEqual([{ name: gate.step.name, passed: true }])
    expect(logs).toHaveLength(1)
    expect(logs[0]).toStartWith("::warning file=")
    expect(logs[0]).toContain(TEST_FILE)
    expect(logs[0]).toContain("Bun 1.4.4 allocator crash exception")
    expect(logs[0]).toContain("https://bun.report/1.4.4/lt138afee6izBggogC6krx0B")
    const summary = readFileSync(gate.summary, "utf8")
    expect(summary).toContain(TEST_FILE)
    expect(summary).toContain("https://bun.report/1.4.4/lt138afee6izBggogC6krx0B")
    expect(summary).toContain("Bun 1.4.4 allocator exception")
  })

  test("retries at most once", async () => {
    const gate = fakeGate({
      output: fixture("allocator-zalloc-property-table.txt"),
      status: 139,
      failures: 2,
    })
    const logs: string[] = []
    const gates: FamilyBundleGateResult[] = []
    await expect(runGate(gate.step, gates, runner(gate, logs))).rejects.toThrow(
      "exited with status 139",
    )
    expect(gate.runs()).toBe(2)
    expect(logs).toHaveLength(1)
    expect(gates).toEqual([])
  })

  test("a retry that fails differently reports the retry's status", async () => {
    const gate = fakeGate({
      output: fixture("allocator-malloc-ci.txt"),
      status: 139,
      retryStatus: 1,
      failures: 2,
    })
    const gates: FamilyBundleGateResult[] = []
    await expect(runGate(gate.step, gates, runner(gate, []))).rejects.toThrow(
      "exited with status 1",
    )
    expect(gate.runs()).toBe(2)
    expect(gates).toEqual([])
  })

  test.each([
    [
      "a Bun 1.4.4 segfault outside the allocator",
      fixture("non-allocator-ffi.txt").replace("tests/ffi-wasi.test.ts", TEST_FILE),
      139,
    ],
    ["a plain exit 139 with no banner", "Segmentation fault (core dumped)\n", 139],
    [
      "a Bun 1.4.5 allocator crash",
      fixture("allocator-malloc-ci.txt").replaceAll("1.4.4", "1.4.5"),
      139,
    ],
    ["an ordinary test failure", fixture("ordinary-failure.txt"), 1],
  ])("does not retry %s", async (_label, output, status) => {
    const gate = fakeGate({ output, status, failures: 1 })
    const logs: string[] = []
    await expect(runGate(gate.step, [], runner(gate, logs))).rejects.toThrow(
      `exited with status ${status}`,
    )
    expect(gate.runs()).toBe(1)
    expect(logs).toEqual([])
    expect(existsSync(gate.summary)).toBe(false)
  })

  test("kills a command that blocks its own event loop", async () => {
    const gate = fakeGate({ output: "", status: 0, failures: 0 })
    const step = {
      ...gate.step,
      args: ["-e", "const spin = () => Promise.resolve().then(spin); spin()"],
      hangCapMs: 500,
    }
    await expect(runGate(step, [], runner(gate, []))).rejects.toThrow("hung and was killed")
  })

  test("kills the processes a hung command started", async () => {
    const gate = shellGate('sh -c "sleep 300 & echo \\$! > pid; wait"', 5_000)
    await expect(runGate(gate.step, [], runner(gate, []))).rejects.toThrow("hung and was killed")
    await expectGone(gate)
  })

  test("fails a command that exits with status 0 and leaves its output open", async () => {
    const gate = shellGate("sleep 300 & echo $! > pid", 5_000)
    const gates: FamilyBundleGateResult[] = []
    await expect(runGate(gate.step, gates, runner(gate, []))).rejects.toThrow("hung and was killed")
    expect(gates).toEqual([])
    await expectGone(gate)
  })

  test("lets a hung command stop what it started in another process group", async () => {
    const gate = detachedChildGate(5_000)
    await expect(runGate(gate.step, [], runner(gate, []))).rejects.toThrow("hung and was killed")
    await expectGone(gate)
  })

  test("fails a hung command that exits with status 0 when it is asked to stop", async () => {
    const gate = shellGate("trap 'exit 0' TERM; echo $$ > pid; while :; do sleep 0.1; done", 5_000)
    const gates: FamilyBundleGateResult[] = []
    await expect(runGate(gate.step, gates, runner(gate, []))).rejects.toThrow("hung and was killed")
    expect(gates).toEqual([])
  })

  test("kills a hung command that ignores the request to stop", async () => {
    const gate = shellGate("trap '' TERM; echo $$ > pid; while :; do sleep 0.1; done", 5_000)
    await expect(runGate(gate.step, [], runner(gate, []))).rejects.toThrow("hung and was killed")
    await expectGone(gate)
  })

  // A shell's background command ignores SIGINT and SIGQUIT, so only the kill ends it.
  test.each(["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"] as const)(
    "takes the gate's processes along when %s stops it",
    async (signal) => {
      const gate = shellGate("sleep 300 & echo $! > pid; wait", HANG_CAP_MS)
      expect(await stopRunner([gate], signal)).toBe(signal)
      await expectGone(gate)
    },
  )

  test.each(["SIGINT", "SIGTERM"] as const)(
    "lets the gate stop what it started in another process group when %s stops it",
    async (signal) => {
      const gate = detachedChildGate(HANG_CAP_MS)
      expect(await stopRunner([gate], signal)).toBe(signal)
      await expectGone(gate)
    },
  )

  test("a signal stops every gate that runs at the time", async () => {
    // The first dies at once. The second ignores the request, and is killed only after a while.
    const quick = shellGate("sleep 300 & echo $! > pid; wait", HANG_CAP_MS)
    const slow = shellGate("trap '' TERM; echo $$ > pid; while :; do sleep 0.1; done", HANG_CAP_MS)
    expect(await stopRunner([quick, slow], "SIGTERM")).toBe("SIGTERM")
    await expectGone(quick)
    await expectGone(slow)
  })

  test("does not retry when the running Bun is not 1.4.4", async () => {
    const gate = fakeGate({ output: fixture("allocator-malloc-ci.txt"), status: 139, failures: 1 })
    const logs: string[] = []
    await expect(runGate(gate.step, [], runner(gate, logs, "1.5.0"))).rejects.toThrow("status 139")
    expect(gate.runs()).toBe(1)
  })

  test("does not retry a gate that runs more than one test file", async () => {
    const gate = fakeGate({
      output: fixture("allocator-malloc-ci.txt"),
      status: 139,
      failures: 1,
      script: `bun test ${TEST_FILE} && bun test tests/git-local-wasi.test.ts`,
    })
    const logs: string[] = []
    await expect(runGate(gate.step, [], runner(gate, logs))).rejects.toThrow("status 139")
    expect(gate.runs()).toBe(1)
  })
})

describe("singleBunTestFile", () => {
  test("accepts a direct single-file bun test", () => {
    expect(
      singleBunTestFile({ name: "t", command: "bun", args: ["test", TEST_FILE], cwd: "." }),
    ).toBe(TEST_FILE)
  })

  test.each([["tests/"], ["--bail"], ["tests/helper.ts"]])("rejects bun test %s", (operand) => {
    expect(
      singleBunTestFile({ name: "t", command: "bun", args: ["test", operand], cwd: "." }),
    ).toBeUndefined()
  })

  test("rejects bun run where there is no package.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-gate-"))
    scratchDirs.push(dir)
    expect(
      singleBunTestFile({ name: "t", command: "bun", args: ["run", SCRIPT], cwd: dir }),
    ).toBeUndefined()
  })

  test("rejects other commands", () => {
    expect(
      singleBunTestFile({ name: "t", command: "node", args: ["--test", TEST_FILE], cwd: "." }),
    ).toBeUndefined()
    expect(
      singleBunTestFile({
        name: "t",
        command: "bun",
        args: ["test", TEST_FILE, "x.test.ts"],
        cwd: ".",
      }),
    ).toBeUndefined()
  })
})
