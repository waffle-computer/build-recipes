import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { resolve } from "node:path";
import type { Readable } from "node:stream";

export const TERMINATION_REASON = {
  TIMEOUT: "timeout",
  ABORT: "abort",
} as const;

export type TerminationReason = (typeof TERMINATION_REASON)[keyof typeof TERMINATION_REASON];

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_KILL_GRACE_MS = 1_000;
const REAP_POLL_MS = 25;
const SIGKILL_WAIT_CAP_MS = 5_000;
const SUPERVISOR_SCRIPT = resolve(import.meta.dirname, "process-group-supervisor.ts");

export type ProcessGroupResult = {
  readonly stdout: string;
  readonly stderr: string;
};

export type ReapOutcome = {
  readonly reaped: boolean;
  readonly pgid: number;
};

export type ProcessGroupAsyncOptions = {
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly signal?: AbortSignal;
  readonly reapGroup?: (pgid: number, killGraceMs: number) => Promise<ReapOutcome>;
};

export type ProcessGroupSyncOptions = {
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly signal?: AbortSignal;
  readonly cancelFile?: string;
};

export type SupervisorPayload = {
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly killGraceMs: number;
  readonly cancelFile?: string;
};

export const SUPERVISOR_STATUS = {
  OK: "ok",
  TIMEOUT: "timeout",
  ABORT: "abort",
  EXIT: "exit",
  ERROR: "error",
} as const;

export type SupervisorOutput =
  | {
      readonly status: typeof SUPERVISOR_STATUS.OK;
      readonly stdout: string;
      readonly stderr: string;
    }
  | {
      readonly status:
        | typeof SUPERVISOR_STATUS.TIMEOUT
        | typeof SUPERVISOR_STATUS.ABORT
        | typeof SUPERVISOR_STATUS.EXIT
        | typeof SUPERVISOR_STATUS.ERROR;
      readonly message: string;
    };

function delayMs(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

export function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function killProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // Process group already exited.
  }
}

async function waitForGroupExit(pgid: number, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (isProcessGroupAlive(pgid) && Date.now() < deadline) {
    await delayMs(REAP_POLL_MS);
  }
  return !isProcessGroupAlive(pgid);
}

export async function reapProcessGroupAsync(
  pgid: number,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
): Promise<ReapOutcome> {
  if (!isProcessGroupAlive(pgid)) return { reaped: true, pgid };
  killProcessGroup(pgid, "SIGTERM");
  const exitedGracefully = await waitForGroupExit(pgid, killGraceMs);
  if (exitedGracefully) return { reaped: true, pgid };
  killProcessGroup(pgid, "SIGKILL");
  const reaped = await waitForGroupExit(pgid, SIGKILL_WAIT_CAP_MS);
  return { reaped, pgid };
}

function buildCloseError(
  reason: TerminationReason | undefined,
  code: number | null,
  executablePath: string,
  timeoutMs: number,
  stderr: string,
): Error | undefined {
  if (reason === TERMINATION_REASON.ABORT) {
    return new Error(`Command aborted: ${executablePath}`);
  }
  if (reason === TERMINATION_REASON.TIMEOUT) {
    return new Error(`Command timed out after ${timeoutMs}ms: ${executablePath}`);
  }
  if (code !== 0) {
    return new Error(`Command exited with status ${String(code)}: ${stderr}`);
  }
  return undefined;
}

function formatOutcomeNote(outcome: ReapOutcome): string | undefined {
  return outcome.reaped ? undefined : `incomplete process-group teardown for pgid ${outcome.pgid}`;
}

function formatTeardownErrorNote(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `process-group teardown failed: ${detail}`;
}

async function awaitTeardownNote(
  teardownPromise: Promise<ReapOutcome> | undefined,
): Promise<string | undefined> {
  if (!teardownPromise) return undefined;
  try {
    return formatOutcomeNote(await teardownPromise);
  } catch (error) {
    return formatTeardownErrorNote(error);
  }
}

function attachTeardownNote(error: Error | undefined, note: string | undefined): Error | undefined {
  if (!note) return error;
  if (!error) return new Error(note);
  return new Error(`${error.message} (${note})`);
}

function releaseChildHandles(child: ChildProcessByStdio<null, Readable, Readable>): void {
  child.stdout.destroy();
  child.stderr.destroy();
  child.unref();
}

type ManagedRunContext = {
  readonly child: ChildProcessByStdio<null, Readable, Readable>;
  readonly executablePath: string;
  readonly timeoutMs: number;
  readonly killGraceMs: number;
  readonly signal?: AbortSignal;
  readonly reapGroup: (pgid: number, killGraceMs: number) => Promise<ReapOutcome>;
  readonly stdoutChunks: Buffer[];
  readonly stderrChunks: Buffer[];
  readonly timer: ReturnType<typeof setTimeout>;
  readonly onAbort: () => void;
  readonly resolvePromise: (value: ProcessGroupResult) => void;
  readonly rejectPromise: (reason: Error) => void;
  terminationReason?: TerminationReason;
  teardownPromise?: Promise<ReapOutcome>;
  settled: boolean;
};

function settleFromTeardownFailure(context: ManagedRunContext, note: string): void {
  if (context.settled) return;
  context.settled = true;
  clearTimeout(context.timer);
  context.signal?.removeEventListener("abort", context.onAbort);
  releaseChildHandles(context.child);
  const stderr = Buffer.concat(context.stderrChunks).toString("utf8");
  const primaryError = buildCloseError(
    context.terminationReason,
    null,
    context.executablePath,
    context.timeoutMs,
    stderr,
  );
  context.rejectPromise(attachTeardownNote(primaryError, note)!);
}

function observeTeardown(context: ManagedRunContext, teardown: Promise<ReapOutcome>): void {
  const onFulfilled = (outcome: ReapOutcome): void => {
    const note = formatOutcomeNote(outcome);
    if (note) settleFromTeardownFailure(context, note);
  };
  const onRejected = (error: unknown): void => {
    settleFromTeardownFailure(context, formatTeardownErrorNote(error));
  };
  teardown.then(onFulfilled, onRejected);
}

function triggerTermination(context: ManagedRunContext, reason: TerminationReason): void {
  if (context.terminationReason !== undefined) return;
  context.terminationReason = reason;
  clearTimeout(context.timer);
  if (context.child.pid === undefined) return;
  const teardown = context.reapGroup(context.child.pid, context.killGraceMs);
  context.teardownPromise = teardown;
  observeTeardown(context, teardown);
}

async function finishManagedRun(
  context: ManagedRunContext,
  primaryError: Error | undefined,
  result: ProcessGroupResult | undefined,
): Promise<void> {
  if (context.settled) return;
  clearTimeout(context.timer);
  context.signal?.removeEventListener("abort", context.onAbort);
  const teardownNote = await awaitTeardownNote(context.teardownPromise);
  if (context.settled) return;
  context.settled = true;
  if (teardownNote) releaseChildHandles(context.child);
  const finalError = attachTeardownNote(primaryError, teardownNote);
  if (finalError) {
    context.rejectPromise(finalError);
    return;
  }
  context.resolvePromise(result!);
}

export async function runProcessGroupAsync(
  executablePath: string,
  args: readonly string[],
  options: ProcessGroupAsyncOptions = {},
): Promise<ProcessGroupResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const reapGroup = options.reapGroup ?? reapProcessGroupAsync;
  if (options.signal?.aborted) {
    throw new Error(`Command aborted: ${executablePath}`);
  }

  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executablePath, args, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const context: ManagedRunContext = {
      child,
      executablePath,
      timeoutMs,
      killGraceMs,
      signal: options.signal,
      reapGroup,
      stdoutChunks: [],
      stderrChunks: [],
      timer: setTimeout(() => triggerTermination(context, TERMINATION_REASON.TIMEOUT), timeoutMs),
      onAbort: () => triggerTermination(context, TERMINATION_REASON.ABORT),
      resolvePromise,
      rejectPromise,
      settled: false,
    };
    options.signal?.addEventListener("abort", context.onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => context.stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => context.stderrChunks.push(chunk));
    child.on("error", (error) => {
      void finishManagedRun(context, error, undefined);
    });
    child.on("close", (code) => {
      const stdout = Buffer.concat(context.stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(context.stderrChunks).toString("utf8");
      const closeError = buildCloseError(
        context.terminationReason,
        code,
        executablePath,
        timeoutMs,
        stderr,
      );
      void finishManagedRun(context, closeError, { stdout, stderr });
    });
  });
}

export function runProcessGroupSync(
  executablePath: string,
  args: readonly string[],
  options: ProcessGroupSyncOptions = {},
): ProcessGroupResult {
  if (options.signal?.aborted) {
    throw new Error(`Command aborted: ${executablePath}`);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const payload: SupervisorPayload = {
    executablePath,
    args,
    timeoutMs,
    killGraceMs,
    cancelFile: options.cancelFile,
  };
  const result = spawnSync(process.execPath, [SUPERVISOR_SCRIPT, JSON.stringify(payload)], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  const raw = (result.stdout ?? "").trim();
  if (raw.length === 0) {
    throw new Error(
      `Process supervisor failed (status ${String(result.status)}): ${result.stderr ?? ""}`,
    );
  }
  const parsed = JSON.parse(raw) as SupervisorOutput;
  if (parsed.status === SUPERVISOR_STATUS.OK) {
    return { stdout: parsed.stdout, stderr: parsed.stderr };
  }
  throw new Error(parsed.message);
}
