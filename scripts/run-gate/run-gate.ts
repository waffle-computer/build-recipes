import { spawn } from "node:child_process"
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { constants } from "node:os"
import { join, relative } from "node:path"
import { matchBunAllocatorCrash, type BunAllocatorCrash } from "./bun-allocator-crash.ts"
import type { FamilyBundleGateResult } from "../../tools/family-bundle.ts"
import { REPO_ROOT, type GateCommand } from "../build-family-specs.ts"

const OUTPUT_TAIL_CHARS = 64 * 1024
const SIGNAL_EXIT_BASE = 128
const BUN_COMMAND = "bun"
const BunSubcommand = { TEST: "test", RUN: "run" } as const
const SINGLE_TEST_FILE = /^[^\s-]\S*\.test\.ts$/
const SINGLE_TEST_FILE_SCRIPT = /^bun test (\S+)$/

export interface GateRun {
  readonly status: number
  readonly output: string
}

interface FinishedGate extends GateRun {
  readonly hung: boolean
}

export interface GateRunnerOptions {
  readonly runningBunVersion: string | undefined
  readonly summaryPath: string | undefined
  readonly log: (line: string) => void
  readonly mirrorOutput: boolean
}

const defaultOptions: GateRunnerOptions = {
  runningBunVersion: process.versions.bun,
  summaryPath: process.env.GITHUB_STEP_SUMMARY,
  log: (line) => console.log(line),
  mirrorOutput: true,
}

export function stripTokens(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env }
  delete cleaned.GITHUB_TOKEN
  delete cleaned.GH_TOKEN
  return cleaned
}

function exitStatus(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code
  return SIGNAL_EXIT_BASE + (signal ? constants.signals[signal] : 0)
}

const FORWARDED_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const

/** Kills a gate with every process it started, which share the group it leads. */
function killGroup(leader: number | undefined): void {
  if (leader === undefined) return
  try {
    process.kill(-leader, constants.signals.SIGKILL)
  } catch (error) {
    // Nothing is left in the group.
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
}

/**
 * A gate leads its own process group, so a signal that stops this process does not reach it.
 * Kills the group on such a signal, then lets the signal take its usual effect. Returns the
 * function that ends this.
 */
function killGroupWithParent(leader: number | undefined): () => void {
  const stop = (signal: NodeJS.Signals) => {
    release()
    killGroup(leader)
    process.kill(process.pid, signal)
  }
  const release = () => {
    for (const signal of FORWARDED_SIGNALS) process.off(signal, stop)
  }
  for (const signal of FORWARDED_SIGNALS) process.on(signal, stop)
  return release
}

/** Runs a gate with inherited stdin, mirroring its output while keeping the tail for diagnosis. */
function spawnGate(step: GateCommand, mirrorOutput: boolean): Promise<FinishedGate> {
  return new Promise((resolve, reject) => {
    let tail = ""
    let hung = false
    const keep = (chunk: Buffer, sink: NodeJS.WriteStream) => {
      if (mirrorOutput) sink.write(chunk)
      tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_TAIL_CHARS)
    }
    const child = spawn(step.command, Array.from(step.args), {
      cwd: step.cwd,
      env: stripTokens({ ...process.env, ...step.env }),
      stdio: ["inherit", "pipe", "pipe"],
      detached: true,
    })
    const release = killGroupWithParent(child.pid)
    child.stdout.on("data", (chunk: Buffer) => keep(chunk, process.stdout))
    child.stderr.on("data", (chunk: Buffer) => keep(chunk, process.stderr))
    const stop = () => {
      hung = true
      killGroup(child.pid)
      // A process that left the group can still hold these open, and "close" waits for them.
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const cap = step.hangCapMs === undefined ? undefined : setTimeout(stop, step.hangCapMs)
    const finish = () => {
      clearTimeout(cap)
      release()
    }
    child.once("error", (error) => {
      finish()
      reject(error)
    })
    child.once("close", (code, signal) => {
      finish()
      resolve({ status: exitStatus(code, signal), output: tail, hung })
    })
  })
}

function packageScript(cwd: string, script: string): string | undefined {
  const manifestPath = join(cwd, "package.json")
  if (!existsSync(manifestPath)) return undefined
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    readonly scripts?: Readonly<Record<string, string>>
  }
  return manifest.scripts?.[script]
}

/**
 * The test file of a gate that runs exactly one `bun test <file>` process, either directly or
 * through a package script that is nothing but that command. Any other gate has none.
 */
export function singleBunTestFile(step: GateCommand): string | undefined {
  if (step.command !== BUN_COMMAND || step.args.length !== 2) return undefined
  const [subcommand, operand] = step.args
  if (!operand) return undefined
  const file = subcommand === BunSubcommand.RUN ? scriptTestFile(step.cwd, operand) : undefined
  const candidate = subcommand === BunSubcommand.TEST ? operand : file
  return candidate !== undefined && SINGLE_TEST_FILE.test(candidate) ? candidate : undefined
}

function scriptTestFile(cwd: string, script: string): string | undefined {
  const command = packageScript(cwd, script)
  return command === undefined ? undefined : SINGLE_TEST_FILE_SCRIPT.exec(command)?.[1]
}

function escapeWorkflowProperty(value: string): string {
  return value
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A")
    .replaceAll(":", "%3A")
    .replaceAll(",", "%2C")
}

function reportRetry(
  step: GateCommand,
  crash: BunAllocatorCrash,
  options: GateRunnerOptions,
): void {
  const message = `Bun 1.4.4 allocator crash exception: ${crash.testFile} segfaulted in mimalloc (${crash.function}, ${crash.site}); retrying this file once. Crash report: ${crash.reportUrl}`
  options.log(
    `::warning file=${escapeWorkflowProperty(relative(REPO_ROOT, join(step.cwd, crash.testFile)))},title=Bun 1.4.4 allocator crash retry::${message}`,
  )
  if (!options.summaryPath) return
  appendFileSync(
    options.summaryPath,
    `### Bun 1.4.4 allocator crash retry\n\n- Gate: \`${step.name}\`\n- Test file: \`${crash.testFile}\`\n- Allocator function: \`${crash.function}\` (${crash.site})\n- Crash report: ${crash.reportUrl}\n\nThis is the Bun 1.4.4 allocator exception; the file was retried once.\n\n`,
  )
}

/** A command can exit with status 0 and leave a process that holds its output until the cap. */
function passed({ hung, status }: FinishedGate): boolean {
  return !hung && status === 0
}

function failure(step: GateCommand, { hung, status }: FinishedGate): Error {
  const command = `${step.command} ${step.args.join(" ")}`
  const outcome = hung
    ? `hung and was killed after ${step.hangCapMs} ms`
    : `exited with status ${status}`
  return new Error(`Gate ${step.name} failed: ${command} ${outcome}`)
}

/**
 * Runs one family gate. A gate that runs a single `bun test` file and crashes with the Bun 1.4.4
 * allocator signature is retried once (see bun-allocator-crash.ts); every other failure
 * fails the gate.
 */
export async function runGate(
  step: GateCommand,
  gates: FamilyBundleGateResult[],
  options: GateRunnerOptions = defaultOptions,
): Promise<void> {
  const first = await spawnGate(step, options.mirrorOutput)
  if (passed(first)) {
    gates.push({ name: step.name, passed: true })
    return
  }
  const testFile = singleBunTestFile(step)
  const crash =
    testFile === undefined || first.hung
      ? undefined
      : matchBunAllocatorCrash({ ...first, testFile, runningBunVersion: options.runningBunVersion })
  if (!crash) throw failure(step, first)
  reportRetry(step, crash, options)
  const retry = await spawnGate(step, options.mirrorOutput)
  if (!passed(retry)) throw failure(step, retry)
  gates.push({ name: step.name, passed: true })
}
