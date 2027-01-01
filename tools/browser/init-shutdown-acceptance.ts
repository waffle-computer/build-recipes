import { BootOutcomeKind, PowerAction, type Runtime } from "@waffle-os/runtime";
import { installPrograms, type ProgramPackage } from "@waffle-os/runtime/programs";
import type { FamilyAcceptanceCase, FamilyAcceptanceSession } from "../acceptance/session.ts";
import { FAMILY } from "../release-schema.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

/** Far longer than any case needs, so a shutdown that waits it out is unmistakable. */
const SHUTDOWN_TIMEOUT_MS = 60_000;
const WELL_BEFORE_TIMEOUT_MS = 30_000;
const CONSOLE_TIMEOUT_MS = 30_000;
const CONSOLE_POLL_MS = 20;
const PROMPT = "ready> ";
const HISTORY_PATH = "/root/.bash_history";
const JOB_RESULT_PATH = "/tmp/job";
const BASH = ["/usr/bin/bash", "--norc", "--noprofile"];
const DASH = ["/usr/bin/dash"];
/** `init` powers off on SIGUSR2. */
const POWER_OFF = "kill -USR2 1";
const JOB_READY_PATH = "/tmp/job.ready";
const JOB_PATH = "/root/job.sh";
/** Needs a second after SIGTERM before its work is saved. */
const JOB = `trap 'sleep 1; echo saved > ${JOB_RESULT_PATH}; exit' TERM
echo job-started
: > ${JOB_READY_PATH}
while :; do sleep 0.1; done
`;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type Booted = Awaited<ReturnType<Runtime["boot"]>>;

function collectConsole(output: ReadableStream<Uint8Array>) {
  const state = { text: "" };
  const done = (async () => {
    const reader = output.getReader();
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      state.text += DECODER.decode(next.value, { stream: true });
    }
  })();
  return { state, done };
}

async function waitForConsole(state: { readonly text: string }, needle: string): Promise<void> {
  const deadline = Date.now() + CONSOLE_TIMEOUT_MS;
  while (!state.text.includes(needle)) {
    assert(
      Date.now() < deadline,
      `The console never showed ${JSON.stringify(needle)}: ${JSON.stringify(state.text)}`,
    );
    await new Promise((resolve) => setTimeout(resolve, CONSOLE_POLL_MS));
  }
}

async function typeLine(terminal: Booted["console"], line: string): Promise<void> {
  const bytes = ENCODER.encode(`${line}\n`);
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = terminal.write(bytes.subarray(offset));
    offset += written;
    if (written === 0) await terminal.writable();
  }
}

interface ShutdownCase {
  readonly command: readonly string[];
  /** Typed one after the other, each once its text has appeared on the console. */
  readonly steps: readonly { readonly after: string; readonly line: string }[];
  readonly check: (runtime: Runtime) => Promise<void>;
}

async function shutDownFromShell(
  createRuntime: () => Runtime,
  packages: readonly ProgramPackage[],
  shutdown: ShutdownCase,
): Promise<void> {
  const runtime = createRuntime();
  try {
    await installPrograms(runtime, packages);
    for (const path of ["/etc", "/root", "/tmp"]) await runtime.filesystem.mkdirp(path);
    await runtime.filesystem.writeFile(
      "/etc/init.toml",
      [
        "version = 1",
        `shutdown_timeout_ms = ${SHUTDOWN_TIMEOUT_MS}`,
        "[console]",
        `command = ${JSON.stringify(shutdown.command)}`,
        'cwd = "/root"',
        "respawn = false",
        "[env]",
        'PATH = "/usr/bin:/bin:/sbin"',
        'HOME = "/root"',
        `HISTFILE = "${HISTORY_PATH}"`,
        'TERM = "dumb"',
        `PS1 = "${PROMPT}"`,
        "",
      ].join("\n"),
    );
    await runtime.filesystem.writeFile(JOB_PATH, JOB);
    const booted = await runtime.boot("/sbin/init");
    const output = collectConsole(booted.console.output);
    let lastTyped = performance.now();
    for (const step of shutdown.steps) {
      await waitForConsole(output.state, step.after);
      lastTyped = performance.now();
      await typeLine(booted.console, step.line);
    }
    const outcome = await booted.result;
    const elapsed = performance.now() - lastTyped;
    await output.done;
    const transcript = JSON.stringify(output.state.text);
    assert(
      outcome.kind === BootOutcomeKind.POWER_ACTION && outcome.action === PowerAction.PowerOff,
      `Expected a power-off, got ${JSON.stringify(outcome)} after ${transcript}`,
    );
    assert(
      elapsed < WELL_BEFORE_TIMEOUT_MS,
      `${shutdown.command[0]} held up the power-off for ${elapsed} ms: ${transcript}`,
    );
    await shutdown.check(runtime);
  } finally {
    await runtime.dispose();
  }
}

async function checkHistory(runtime: Runtime): Promise<void> {
  const history = await runtime.filesystem.readText(HISTORY_PATH);
  assert(
    history?.includes("echo typed-$((1+1))"),
    `bash did not save its history: ${JSON.stringify(history)}`,
  );
}

async function checkJobFinished(runtime: Runtime): Promise<void> {
  const saved = await runtime.filesystem.readText(JOB_RESULT_PATH).catch(() => undefined);
  assert(saved === "saved\n", `The job was cut short: ${JSON.stringify(saved)}`);
}

const IDLE_STEPS = [
  { after: PROMPT, line: "echo typed-$((1+1))" },
  { after: "typed-2", line: POWER_OFF },
];

const SHUTDOWN_CASES: readonly ShutdownCase[] = [
  { command: BASH, steps: IDLE_STEPS, check: checkHistory },
  { command: DASH, steps: IDLE_STEPS, check: async () => {} },
  {
    command: BASH,
    steps: [
      // The subshell has the shell's own command line.
      { after: PROMPT, line: `(. ${JOB_PATH}) &` },
      { after: "job-started", line: POWER_OFF },
    ],
    check: checkJobFinished,
  },
  {
    command: BASH,
    steps: [
      {
        after: PROMPT,
        line: `(until [ -e ${JOB_READY_PATH} ]; do sleep 0.1; done; ${POWER_OFF}) & bash ${JOB_PATH}`,
      },
    ],
    check: checkJobFinished,
  },
];

async function runInitShutdownAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  const needed: readonly string[] = [FAMILY.INIT, FAMILY.BASH, FAMILY.DASH, FAMILY.COREUTILS];
  // Only the browser qualification can boot `init` in a runtime of its own.
  if (!session.scheduleAfterRuntimeDispose) return;
  const packages = (session.packages ?? []).filter((pkg) => needed.includes(pkg.name));
  assert(packages.length === needed.length, `Need ${needed.join(", ")} to shut down real shells`);

  session.scheduleAfterRuntimeDispose(async (createRuntime) => {
    for (const shutdown of SHUTDOWN_CASES)
      await shutDownFromShell(createRuntime, packages, shutdown);
  });
}

export const initShutdownAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  {
    name: "init power-off from idle bash and dash, and from bash with a job that handles SIGTERM",
    family: FAMILY.INIT,
    needs: [FAMILY.BASH, FAMILY.DASH, FAMILY.COREUTILS],
    run: runInitShutdownAcceptance,
  },
];
