import { spawn, type ChildProcess } from "node:child_process"
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { constants } from "node:os"
import { join, relative } from "node:path"
import { matchBunAllocatorCrash, type BunAllocatorCrash } from "./bun-allocator-crash.ts"
import { labelledOutput } from "./labelled-output.ts"
import { stopGroup } from "./process-group.ts"
import type { FamilyBundleGateResult } from "../../tools/family-bundle.ts"
import { withCargoHome } from "../../tools/offline/build-paths.ts"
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
  /** Names the gate on every mirrored line, for gates that run side by side. */
  readonly labelOutput: boolean
}

export const defaultGateRunnerOptions: GateRunnerOptions = {
  runningBunVersion: process.versions.bun,
  summaryPath: process.env.GITHUB_STEP_SUMMARY,
  log: (line) => console.log(line),
  mirrorOutput: true,
  labelOutput: false,
}

interface OutputMirror {
  readonly add: (chunk: Buffer) => void
  readonly end: () => void
}

const NO_MIRROR: OutputMirror = { add: () => {}, end: () => {} }

function mirrorTo(
  sink: NodeJS.WriteStream,
  step: GateCommand,
  { mirrorOutput, labelOutput }: GateRunnerOptions,
): OutputMirror {
  if (!mirrorOutput) return NO_MIRROR
  if (labelOutput) return labelledOutput(step.name, (text) => sink.write(text))
  return { ...NO_MIRROR, add: (chunk) => sink.write(chunk) }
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

const FORWARDED_SIGNALS = ["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"] as const

/** Passes the signals that stop this process to `stop` instead, until the returned function runs. */
function interceptSignals(stop: (signal: NodeJS.Signals) => void): () => void {
  for (const signal of FORWARDED_SIGNALS) process.on(signal, stop)
  return () => {
    for (const signal of FORWARDED_SIGNALS) process.off(signal, stop)
  }
}

/**
 * Runs a gate with inherited stdin, mirroring its output while keeping the tail for diagnosis.
 *
 * The gate leads its own process group, so that all of it can be stopped. A signal to this process
 * does not reach that group by itself: it is passed on, and takes its usual effect here once the
 * gate has stopped. The returned promise then never settles, so no other gate starts.
 */
function spawnGate(step: GateCommand, options: GateRunnerOptions): Promise<FinishedGate> {
  return new Promise((resolve, reject) => {
    let tail = ""
    let hung = false
    let stopping: Promise<void> | undefined
    let interruptedBy: NodeJS.Signals | undefined
    const stdout = mirrorTo(process.stdout, step, options)
    const stderr = mirrorTo(process.stderr, step, options)
    const keep = (chunk: Buffer, mirror: OutputMirror) => {
      mirror.add(chunk)
      tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_TAIL_CHARS)
    }
    const stop = (signal: NodeJS.Signals) => {
      stopping ??= stopGate(child, signal)
      return stopping
    }
    const release = interceptSignals((signal) => {
      if (interruptedBy) return
      interruptedBy = signal
      void stop(signal).then(() => {
        release()
        process.kill(process.pid, signal)
      })
    })
    const child = spawn(step.command, Array.from(step.args), {
      cwd: step.cwd,
      env: withCargoHome(stripTokens({ ...process.env, ...step.env })),
      stdio: ["inherit", "pipe", "pipe"],
      detached: true,
    })
    child.stdout.on("data", (chunk: Buffer) => keep(chunk, stdout))
    child.stderr.on("data", (chunk: Buffer) => keep(chunk, stderr))
    const onCap = () => {
      hung = true
      void stop("SIGTERM")
    }
    const cap = step.hangCapMs === undefined ? undefined : setTimeout(onCap, step.hangCapMs)
    const settle = async (report: () => void) => {
      clearTimeout(cap)
      stdout.end()
      stderr.end()
      await stopping
      if (interruptedBy) return
      release()
      report()
    }
    child.once("error", (error) => void settle(() => reject(error)))
    child.once("close", (code, signal) => {
      void settle(() => resolve({ status: exitStatus(code, signal), output: tail, hung }))
    })
  })
}

async function stopGate(gate: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (gate.pid !== undefined) await stopGroup(gate.pid, signal)
  // A process that left the group can still hold these open, and "close" waits for them.
  gate.stdout?.destroy()
  gate.stderr?.destroy()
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
  options: GateRunnerOptions = defaultGateRunnerOptions,
): Promise<void> {
  const first = await spawnGate(step, options)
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
  const retry = await spawnGate(step, options)
  if (!passed(retry)) throw failure(step, retry)
  gates.push({ name: step.name, passed: true })
}
