import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { closeSync, openSync } from "node:fs"
import { createInterface } from "node:readline"
import type { Writable } from "node:stream"
import { join, resolve } from "node:path"
import { resolveHostTool } from "../../../../tools/staged-cache/primitives.ts"
import { BLENDER_INSTALL } from "../../scripts/install.ts"
import { repoRoot, workRoot } from "../../scripts/lock.ts"
import { BLENDER_PROGRAM } from "../../scripts/options.ts"
import type { RunRequest, RunResult, SessionSetup } from "./protocol.ts"

const WORKER = resolve(import.meta.dirname, "session-worker.ts")
/** Runs per worker process. A fresh one returns the host memory of finished sessions. */
const RUNS_PER_WORKER = 20

interface Job {
  readonly request: RunRequest
  readonly settle: (result: Promise<RunResult>) => void
}

/** One Node process holding one runtime. It runs requests one at a time. */
class SessionWorker {
  readonly #child: ChildProcess
  readonly #requests: Writable
  readonly #results: AsyncIterator<string>

  constructor(setup: SessionSetup, log: string) {
    const diagnostics = openSync(log, "a")
    const node = resolveHostTool("node", repoRoot, process.env)
    const args = ["--disable-warning=ExperimentalWarning", WORKER, JSON.stringify(setup)]
    this.#child = spawn(node, args, { stdio: ["pipe", "pipe", diagnostics] })
    closeSync(diagnostics)
    const { stdin, stdout } = this.#child
    assert.ok(stdin && stdout, "The session worker has no pipes")
    this.#requests = stdin
    this.#results = createInterface({ input: stdout })[Symbol.asyncIterator]()
  }

  async run(request: RunRequest): Promise<RunResult> {
    this.#requests.write(`${JSON.stringify(request)}\n`)
    const { done, value } = await this.#results.next()
    assert.ok(!done, "The session worker ended before it reported a result")
    return JSON.parse(value) as RunResult
  }

  /** Let the process finish by itself, so its runtime releases what it holds. */
  async close(): Promise<void> {
    if (this.#child.exitCode !== null) return
    this.#requests.end()
    await once(this.#child, "exit")
  }

  kill(): void {
    this.#child.kill("SIGKILL")
  }
}

/** Runs Blender sessions on a fixed number of workers, in the order they are requested. */
export class SessionPool {
  readonly #setup: SessionSetup
  readonly #workerLog: string
  readonly #jobs: Job[] = []
  readonly #workers = new Set<SessionWorker>()
  #free: number

  /** Workers append what the runtime reports to `worker.log` in `logs`. */
  constructor(size: number, deadlineMs: number, logs: string) {
    this.#free = size
    this.#workerLog = join(logs, "worker.log")
    this.#setup = {
      install: BLENDER_INSTALL.root,
      work: workRoot,
      environment: BLENDER_INSTALL.environment,
      program: {
        path: BLENDER_PROGRAM,
        wasm: BLENDER_INSTALL.program,
        receipt: BLENDER_INSTALL.receipt,
      },
      deadlineMs,
    }
  }

  run(request: RunRequest): Promise<RunResult> {
    const { promise, resolve: settle } = Promise.withResolvers<RunResult>()
    // A run may fail before anyone awaits it; the caller still sees the failure.
    promise.catch(() => {})
    this.#jobs.push({ request, settle })
    if (this.#free > 0) {
      this.#free -= 1
      void this.#drain()
    }
    return promise
  }

  async #drain(): Promise<void> {
    let worker: SessionWorker | undefined
    let runs = 0
    for (let job = this.#jobs.shift(); job; job = this.#jobs.shift()) {
      worker ??= this.#start()
      const result = worker.run(job.request)
      job.settle(result)
      const survived = await result.then(
        () => true,
        () => false,
      )
      runs += 1
      if (survived && runs < RUNS_PER_WORKER) continue
      await this.#retire(worker)
      worker = undefined
      runs = 0
    }
    // Before the last worker closes, so a run requested meanwhile starts its own.
    this.#free += 1
    if (worker) await this.#retire(worker)
  }

  #start(): SessionWorker {
    const worker = new SessionWorker(this.#setup, this.#workerLog)
    this.#workers.add(worker)
    return worker
  }

  async #retire(worker: SessionWorker): Promise<void> {
    await worker.close()
    this.#workers.delete(worker)
  }

  /** Stop every worker, whatever it is running. */
  dispose(): void {
    this.#jobs.length = 0
    for (const worker of this.#workers) worker.kill()
  }
}
