import type { Runtime, SpawnCommandOptions } from "@waffle-os/runtime";
import { installPrograms, type ProgramPackage } from "@waffle-os/runtime/programs";
import type { DnsWorld } from "../network-fixtures/dns-world.ts";
import type { UdpEgressWorld } from "../network-fixtures/udp-egress-world.ts";
import type { CanonicalFamily } from "../release-schema.ts";
import { errorText } from "./error-text.ts";
import {
  LAUNCHER_PATH,
  launcherArguments,
  Signal,
  type LaunchRequest,
  type ProcessExit,
} from "./launch.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const PATH = "/usr/bin:/bin";
/** A command that hangs ends after this time, and its case fails. */
const COMMAND_DEADLINE_MS = 120_000;
const OUTPUT_WAIT_MS = 30_000;
const OUTPUT_POLL_MS = 5;

export interface Execution {
  readonly exit: ProcessExit;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

export interface RunningProgram {
  readonly exit: Promise<ProcessExit>;
  /** Everything it has written so far. */
  readonly output: () => Pick<Execution, "stdout" | "stderr">;
  readonly waitForOutput: (text: string) => Promise<void>;
  readonly signal: (signal: number) => Promise<void>;
}

export interface FamilyAcceptanceCase {
  readonly name: string;
  readonly family: CanonicalFamily;
  /** Other families whose programs the case runs. It is skipped when one is not selected. */
  readonly needs?: readonly CanonicalFamily[];
  readonly run: (session: FamilyAcceptanceSession) => Promise<void>;
}

export interface PythonBrowserNetworkContext {
  readonly dns: DnsWorld;
  readonly udp: UdpEgressWorld;
  readonly tag: string;
}

export type PostDisposeAcceptanceTask = (createRuntime: () => Runtime) => Promise<void>;

export interface FamilyAcceptanceSession {
  readonly runtime: Runtime;
  readonly filesystem: Runtime["filesystem"];
  readonly pythonNetwork?: PythonBrowserNetworkContext;
  readonly scheduleAfterRuntimeDispose?: (task: PostDisposeAcceptanceTask) => void;
  readonly packages: readonly ProgramPackage[];
  exec(request: LaunchRequest): Promise<Execution>;
  spawn(request: LaunchRequest): RunningProgram;
}

export interface ProgramAcceptanceOptions {
  readonly runtime: Runtime;
  readonly packages: readonly ProgramPackage[];
  /**
   * Starts every program through the launcher, which gives it `argv[0]`, redirects and a umask. Without it a program gets
   * its path as `argv[0]`. Its source is C, so a browser run that compiles nothing goes without.
   */
  readonly launcher?: ProgramPackage;
  readonly pythonNetwork?: PythonBrowserNetworkContext;
  readonly scheduleAfterRuntimeDispose?: (task: PostDisposeAcceptanceTask) => void;
}

export interface FamilyAcceptanceOptions extends ProgramAcceptanceOptions {
  readonly cases: readonly FamilyAcceptanceCase[];
}

export function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

export function required<T>(value: T | undefined, label: string): T {
  assert(value !== undefined, `Missing value: ${label}`);
  return value;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function toBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? encoder.encode(value) : value;
}

/** An input that a test writes while the program runs. A write ends once the program's pipe has taken it. */
export function openInput() {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  return {
    stdin: readable,
    write: (chunk: string | Uint8Array) => writer.write(toBytes(chunk)),
    close: () => writer.close(),
  };
}

export function commandRequest(
  argv: readonly string[],
  cwd = "/",
  env: Readonly<Record<string, string>> = {},
): LaunchRequest {
  const program = required(argv[0], "argv[0]");
  return { executable: `/usr/bin/${program}`, argv, cwd, env: { PATH, PWD: cwd, ...env } };
}

export function stdinCommandRequest(
  argv: readonly string[],
  stdin: string | Uint8Array,
  cwd = "/",
  env: Readonly<Record<string, string>> = {},
): LaunchRequest {
  return { ...commandRequest(argv, cwd, env), stdin };
}

export function expectBytes(
  actual: Uint8Array,
  expected: string | Uint8Array,
  label: string,
): void {
  const wanted = toBytes(expected);
  assert(
    actual.length === wanted.length,
    `${label}: byte length ${actual.length} != ${wanted.length}; actual=${JSON.stringify(decoder.decode(actual))}`,
  );
  for (let index = 0; index < actual.length; index += 1) {
    assert(actual[index] === wanted[index], `${label}: byte ${index} differs`);
  }
}

export function expectExit(exit: ProcessExit, code: number): void {
  assert(
    exit.kind === "exited" && exit.code === code,
    `Unexpected process exit: ${JSON.stringify(exit)}`,
  );
}

export function expectExecution(
  result: Execution,
  status: number,
  stdout: string | Uint8Array,
  stderr: string | Uint8Array = "",
): void {
  expectExit(result.exit, status);
  expectBytes(result.stdout, stdout, "stdout");
  expectBytes(result.stderr, stderr, "stderr");
}

type RunningCommand = ReturnType<Runtime["spawn"]>;

class Session implements FamilyAcceptanceSession {
  readonly runtime: Runtime;
  readonly filesystem: Runtime["filesystem"];
  readonly pythonNetwork?: PythonBrowserNetworkContext;
  readonly scheduleAfterRuntimeDispose?: (task: PostDisposeAcceptanceTask) => void;
  readonly packages: readonly ProgramPackage[];
  private readonly running = new Set<RunningCommand>();
  private readonly launcher: boolean;

  constructor(options: ProgramAcceptanceOptions) {
    this.runtime = options.runtime;
    this.filesystem = options.runtime.filesystem;
    this.pythonNetwork = options.pythonNetwork;
    this.scheduleAfterRuntimeDispose = options.scheduleAfterRuntimeDispose;
    this.packages = options.packages;
    this.launcher = options.launcher !== undefined;
  }

  private start(request: LaunchRequest, options: SpawnCommandOptions): RunningCommand {
    if (this.launcher)
      return this.runtime.spawn(LAUNCHER_PATH, launcherArguments(request), options);
    const { redirects = [], before = [], umask } = request;
    assert(!redirects.length && !before.length && umask === undefined, "This needs the launcher");
    return this.runtime.spawn(request.executable, request.argv.slice(1), options);
  }

  spawn(request: LaunchRequest): RunningProgram {
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];
    const { cwd, env, stdin } = request;
    const command = this.start(request, {
      cwd,
      env,
      ...(stdin === undefined ? {} : { stdin: typeof stdin === "string" ? toBytes(stdin) : stdin }),
      stdout: { limitBytes: 0, onChunk: (chunk) => void stdout.push(chunk) },
      stderr: { limitBytes: 0, onChunk: (chunk) => void stderr.push(chunk) },
      deadlineMs: COMMAND_DEADLINE_MS,
      ...(this.pythonNetwork ? { networkEgress: egressOf(this.pythonNetwork) } : {}),
    });
    this.running.add(command);
    const output = () => ({ stdout: concatBytes(stdout), stderr: concatBytes(stderr) });
    const exit = command.result
      .then(({ exit: ended, stopRequested }) => {
        assert(stopRequested !== "deadline", `${request.argv.join(" ")} ran into its time limit`);
        return required(ended ?? undefined, `exit of ${request.argv.join(" ")}`);
      })
      .finally(() => this.running.delete(command));
    return {
      exit,
      output,
      waitForOutput: (text) => waitForText(() => output().stdout, text),
      signal: (signal) => command.signal(signal),
    };
  }

  async exec(request: LaunchRequest): Promise<Execution> {
    const running = this.spawn(request);
    const exit = await running.exit;
    return { exit, ...running.output() };
  }

  async dispose(): Promise<void> {
    await Promise.all(Array.from(this.running, (command) => command.signal(Signal.SIGKILL)));
    await Promise.all(Array.from(this.running, (command) => command.result));
  }
}

async function waitForText(stdout: () => Uint8Array, text: string): Promise<void> {
  const deadline = performance.now() + OUTPUT_WAIT_MS;
  while (!decoder.decode(stdout()).includes(text)) {
    assert(performance.now() < deadline, `Timed out waiting for output: ${text}`);
    await new Promise((resolve) => setTimeout(resolve, OUTPUT_POLL_MS));
  }
}

function egressOf({ dns, udp, tag }: PythonBrowserNetworkContext) {
  return { ...dns.egress(tag, "192.0.2.1"), ...udp.egress(tag) };
}

function describeValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function describeFailure(error: unknown, indent: string): string {
  if (error instanceof AggregateError) {
    const members = error.errors.map((member) => describeFailure(member, `${indent}  `));
    return [indent + error.message.split("\n", 1)[0]].concat(members).join("\n");
  }
  if (!(error instanceof Error)) return indent + describeValue(error);
  if (error.cause === undefined) return indent + errorText(error);
  return `${indent}${error.message}:\n${describeFailure(error.cause, `${indent}  `)}`;
}

function failureReport(header: string, errors: readonly unknown[]): AggregateError {
  const lines = [header].concat(errors.map((error) => describeFailure(error, "  ")));
  return new AggregateError(errors, lines.join("\n"));
}

async function runCase(
  session: FamilyAcceptanceSession,
  acceptanceCase: FamilyAcceptanceCase,
): Promise<unknown> {
  try {
    await acceptanceCase.run(session);
    return undefined;
  } catch (error) {
    return new Error(`Acceptance case failed (${acceptanceCase.family}: ${acceptanceCase.name})`, {
      cause: error,
    });
  }
}

export async function runCases(
  session: FamilyAcceptanceSession,
  cases: readonly FamilyAcceptanceCase[],
): Promise<string[]> {
  const completed: string[] = [];
  const errors: unknown[] = [];
  for (const acceptanceCase of cases) {
    const error = await runCase(session, acceptanceCase);
    if (error) errors.push(error);
    else completed.push(acceptanceCase.name);
  }
  if (!errors.length) return completed;
  throw failureReport(
    `Family acceptance failures; completed ${completed.length}/${cases.length}`,
    errors,
  );
}

export async function withProgramAcceptance<Result>(
  options: ProgramAcceptanceOptions,
  run: (session: FamilyAcceptanceSession) => Promise<Result>,
): Promise<Result> {
  const packages = options.packages.concat(options.launcher ?? []);
  const installation = await installPrograms(options.runtime, packages);
  const session = new Session(options);
  const outcome = await Promise.try(run, session).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const end = async () => {
    try {
      await session.dispose();
    } finally {
      await installation.dispose();
    }
  };
  const cleanup = await end().then(
    () => undefined,
    (error: unknown) => ({ error }),
  );
  if (!outcome.ok && cleanup) {
    throw failureReport("Family acceptance failed, and so did its cleanup", [
      outcome.error,
      cleanup.error,
    ]);
  }
  if (!outcome.ok) throw outcome.error;
  if (cleanup) throw cleanup.error;
  return outcome.value;
}

export function runFamilyAcceptance({
  cases,
  ...options
}: FamilyAcceptanceOptions): Promise<string[]> {
  return withProgramAcceptance(options, (session) => runCases(session, cases));
}
