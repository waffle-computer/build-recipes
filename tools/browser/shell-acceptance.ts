import type { Runtime } from "@waffle-os/runtime";
import type { FamilyAcceptanceCase, FamilyAcceptanceSession } from "../acceptance/session.ts";
import { FAMILY } from "../release-schema.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SHELL_PATH = "/usr/bin:/bin";
const SHELL_DEADLINE_MS = 60_000;
const PTY_COLS = 80;
const PTY_ROWS = 24;
const PTY_TIMEOUT_MS = 30_000;
const PTY_POLL_MS = 20;
const LARGE_HEREDOC_LEN = 70_000;
const PROMPT_TEXT = "accept> ";
const BASH_TERMCAP = "xterm|accept:co#80:li#24:am:ce=\\E[K:up=\\E[A:le=^H:cl=\\E[H\\E[2J:";

/** Far longer than SHELL_DEADLINE_MS, so a sleep that no signal ends fails the case. */
const LONG_SLEEP_SECONDS = 600;
const SHORT_SLEEP_MS = 200;

const EXIT_KIND = {
  EXITED: "exited",
} as const;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function runShellCommand(
  runtime: Runtime,
  executable: string,
  script: string,
  cwd: string,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  const result = await runtime.run(executable, ["-c", script], {
    cwd,
    env: {
      HOME: "/",
      TERM: "xterm",
      LC_ALL: "C",
      PATH: SHELL_PATH,
      PWD: cwd,
    },
    deadlineMs: SHELL_DEADLINE_MS,
  });
  assert(
    result.stopRequested === undefined,
    `${executable} stopped (${String(result.stopRequested)}) on ${script}`,
  );
  assert(
    result.exit?.kind === EXIT_KIND.EXITED,
    `${executable} exited abnormally: ${JSON.stringify(result.exit)}`,
  );
  return {
    code: result.exit.code,
    stdout: decoder.decode(result.stdout.bytes),
    stderr: decoder.decode(result.stderr.bytes),
  };
}

interface BrowserPtySession {
  readonly send: (text: string) => Promise<void>;
  readonly waitFor: (needle: string, fromIndex?: number) => Promise<number>;
  /** Waits for a pattern with one group; returns the group and where the match ends. */
  readonly waitForMatch: (
    pattern: RegExp,
    fromIndex: number,
  ) => Promise<{ readonly group: string; readonly end: number }>;
  readonly waitForExit: () => Promise<number>;
  readonly close: () => Promise<void>;
}

interface BrowserPtyState {
  transcript: string;
  readDone: boolean;
}

type BrowserTerminal = ReturnType<Runtime["openTerminal"]>;
type BrowserProcess = ReturnType<Runtime["spawn"]>;

async function readBrowserTerminalChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: BrowserPtyState,
): Promise<void> {
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    state.transcript += decoder.decode(next.value, { stream: true });
  }
  state.transcript += decoder.decode();
}

async function drainBrowserTerminal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: BrowserPtyState,
): Promise<void> {
  try {
    await readBrowserTerminalChunks(reader, state);
  } finally {
    state.readDone = true;
  }
}

async function pollBrowserOutput<T>(
  state: BrowserPtyState,
  needle: string | RegExp,
  fromIndex: number,
  find: () => T | undefined,
): Promise<T> {
  const deadline = Date.now() + PTY_TIMEOUT_MS;
  for (;;) {
    const found = find();
    if (found !== undefined) return found;
    if (Date.now() > deadline || state.readDone) {
      throw new Error(
        `PTY wait timed out for ${JSON.stringify(String(needle))} in ${JSON.stringify(state.transcript.slice(fromIndex))}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, PTY_POLL_MS));
  }
}

function waitForBrowserOutput(
  state: BrowserPtyState,
  needle: string,
  fromIndex: number,
): Promise<number> {
  return pollBrowserOutput(state, needle, fromIndex, () => {
    const idx = state.transcript.indexOf(needle, fromIndex);
    return idx === -1 ? undefined : idx + needle.length;
  });
}

function waitForBrowserMatch(state: BrowserPtyState, pattern: RegExp, fromIndex: number) {
  return pollBrowserOutput(state, pattern, fromIndex, () => {
    const match = pattern.exec(state.transcript.slice(fromIndex));
    if (match?.[1] === undefined) return undefined;
    return { group: match[1], end: fromIndex + match.index + match[0].length };
  });
}

async function writeBrowserTerminal(terminal: BrowserTerminal, text: string): Promise<void> {
  const bytes = encoder.encode(text);
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = terminal.write(bytes.subarray(offset));
    if (written > 0) {
      offset += written;
      continue;
    }
    await terminal.writable();
  }
}

async function awaitBrowserPtyExit(
  proc: BrowserProcess,
  terminal: BrowserTerminal,
  pump: Promise<void>,
): Promise<number> {
  const result = await proc.result;
  terminal.close();
  await pump.catch(() => undefined);
  assert(
    result.exit?.kind === EXIT_KIND.EXITED,
    `PTY shell exited abnormally: ${JSON.stringify(result.exit)}`,
  );
  return result.exit.code;
}

function startBrowserPtyShell(
  runtime: Runtime,
  executable: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): BrowserPtySession {
  const terminal = runtime.openTerminal({ cols: PTY_COLS, rows: PTY_ROWS });
  const reader = terminal.output.getReader();
  const state: BrowserPtyState = { transcript: "", readDone: false };
  const pump = drainBrowserTerminal(reader, state);

  const proc = runtime.spawn(executable, Array.from(args), {
    cwd: "/",
    env: {
      HOME: "/",
      TERM: "xterm",
      LC_ALL: "C",
      PATH: SHELL_PATH,
      PS1: PROMPT_TEXT,
      ...env,
    },
    terminal,
    deadlineMs: SHELL_DEADLINE_MS,
  });

  return {
    send: (text) => writeBrowserTerminal(terminal, text),
    waitFor: (needle, fromIndex = 0) => waitForBrowserOutput(state, needle, fromIndex),
    waitForMatch: (pattern, fromIndex) => waitForBrowserMatch(state, pattern, fromIndex),
    waitForExit: () => awaitBrowserPtyExit(proc, terminal, pump),
    close: async () => {
      await proc.kill().catch(() => undefined);
      terminal.close();
      await reader.cancel().catch(() => undefined);
      await pump.catch(() => undefined);
    },
  };
}

async function runDashAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-dash");
  await session.filesystem.mkdirp("/tmp");

  const pipeAndSub = await runShellCommand(
    session.runtime,
    "/usr/bin/dash",
    'printf "alpha\\n" | { read x; echo "p:$x"; }; v=outer; (v=inner; echo "s:$v"); echo "o:$v"; c=$(echo cmdsub); echo "c:$c"',
    "/accept-dash",
  );
  assert(
    pipeAndSub.code === 0 &&
      pipeAndSub.stderr === "" &&
      pipeAndSub.stdout === "p:alpha\ns:inner\no:outer\nc:cmdsub\n",
    `Unexpected dash pipeline/subshell output: ${JSON.stringify(pipeAndSub)}`,
  );

  const heredoc = await runShellCommand(
    session.runtime,
    "/usr/bin/dash",
    `read line <<'EOF'\n${"x".repeat(LARGE_HEREDOC_LEN)}\nEOF\necho "\${#line}"`,
    "/accept-dash",
  );
  assert(
    heredoc.code === 0 && heredoc.stderr === "" && heredoc.stdout === `${LARGE_HEREDOC_LEN}\n`,
    `Unexpected dash >64 KiB heredoc output: ${JSON.stringify(heredoc)}`,
  );

  const trapsAndExec = await runShellCommand(
    session.runtime,
    "/bin/sh",
    "trap 'echo caught' INT; kill -INT $$; exec /usr/bin/dash -c 'echo exec-ok'",
    "/accept-dash",
  );
  assert(
    trapsAndExec.code === 0 &&
      trapsAndExec.stderr === "" &&
      trapsAndExec.stdout === "caught\nexec-ok\n",
    `Unexpected dash trap/exec output: ${JSON.stringify(trapsAndExec)}`,
  );

  const pty = startBrowserPtyShell(session.runtime, "/usr/bin/dash", ["-i"], {});
  try {
    let cursor = await pty.waitFor(PROMPT_TEXT, 0);
    await pty.send("echo partial");
    cursor = await pty.waitFor("echo partial", cursor);
    await pty.send("\x03");
    cursor = await pty.waitFor(PROMPT_TEXT, cursor);
    await pty.send("echo code=$?\n");
    cursor = await pty.waitFor("code=130", cursor);
    cursor = await pty.waitFor(PROMPT_TEXT, cursor);
    await pty.send("true\n");
    cursor = await pty.waitFor(PROMPT_TEXT, cursor);
    await pty.send("\x04");
    const exitCode = await pty.waitForExit();
    assert(exitCode === 0, `dash PTY Ctrl-D exited with ${exitCode}`);
  } finally {
    await pty.close();
  }
}

async function runBashAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-bash");
  await session.filesystem.mkdirp("/tmp");

  const features = await runShellCommand(
    session.runtime,
    "/usr/bin/bash",
    'a=(one "two three" four); declare -A m=([k]=val); read -r ps < <(echo procsub); echo "${#a[@]}:${a[1]}:${m[k]}:$ps"; printf "pipe\\n" | { read x; echo "got:$x"; }',
    "/accept-bash",
  );
  assert(
    features.code === 0 &&
      features.stderr === "" &&
      features.stdout === "3:two three:val:procsub\ngot:pipe\n",
    `Unexpected bash features output: ${JSON.stringify(features)}`,
  );

  const pipefail = await runShellCommand(
    session.runtime,
    "/bin/bash",
    "set -o pipefail; false | true",
    "/accept-bash",
  );
  assert(
    pipefail.code === 1 && pipefail.stdout === "" && pipefail.stderr === "",
    `Unexpected bash pipefail outcome: ${JSON.stringify(pipefail)}`,
  );

  const pty = startBrowserPtyShell(
    session.runtime,
    "/usr/bin/bash",
    ["--norc", "--noprofile", "-i"],
    { TERMCAP: BASH_TERMCAP },
  );
  try {
    let cursor = await pty.waitFor(PROMPT_TEXT, 0);
    await pty.send("echo aborted");
    cursor = await pty.waitFor("echo aborted", cursor);
    await pty.send("\x03");
    cursor = await pty.waitFor(PROMPT_TEXT, cursor);
    await pty.send("echo int=$?\n");
    cursor = await pty.waitFor("int=130", cursor);
    cursor = await pty.waitFor(PROMPT_TEXT, cursor);

    await pty.send("set -m\n");
    cursor = await pty.waitFor(PROMPT_TEXT, cursor);
    await pty.send("/usr/bin/bash -c 'printf \"RDY%s\\n\" OK; read line'\n");
    cursor = await pty.waitFor("RDYOK", cursor);
    await pty.send("\x1a");
    cursor = await pty.waitFor("Stopped", cursor);
    cursor = await pty.waitFor(PROMPT_TEXT, cursor);
    await pty.send("jobs\n");
    cursor = await pty.waitFor("Stopped", cursor);
    cursor = await pty.waitFor(PROMPT_TEXT, cursor);
    await pty.send("fg\n");
    cursor = await pty.waitFor("/usr/bin/bash -c", cursor);
    await pty.send("\x03");
    cursor = await pty.waitFor(PROMPT_TEXT, cursor);

    await pty.send("exit 0\n");
    const exitCode = await pty.waitForExit();
    assert(exitCode === 0, `bash PTY exited with ${exitCode}`);
  } finally {
    await pty.close();
  }
}

async function waitForProcessName(runtime: Runtime, pid: string, name: string): Promise<void> {
  const deadline = Date.now() + PTY_TIMEOUT_MS;
  for (;;) {
    const comm = await runtime.filesystem.readText(`/proc/${pid}/comm`).catch(() => undefined);
    if (comm?.trim() === name) return;
    assert(Date.now() < deadline, `Process ${pid} is ${JSON.stringify(comm)}, not ${name}`);
    await new Promise((resolve) => setTimeout(resolve, PTY_POLL_MS));
  }
}

async function runBashSleepAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  const started = performance.now();
  const scripted = await runShellCommand(
    session.runtime,
    "/usr/bin/bash",
    `sleep 0.2; echo "slept:$?"; sleep ${LONG_SLEEP_SECONDS} & kill -TERM $!; wait $!; echo "term:$?"; sleep 1x; echo "invalid:$?"`,
    "/",
  );
  const elapsed = performance.now() - started;
  assert(
    scripted.code === 0 && scripted.stdout === "slept:0\nterm:143\ninvalid:1\n",
    `Unexpected sleep statuses in bash: ${JSON.stringify(scripted)}`,
  );
  assert(
    scripted.stderr.includes("sleep: invalid time interval '1x'"),
    `Unexpected sleep message in bash: ${JSON.stringify(scripted.stderr)}`,
  );
  assert(elapsed >= SHORT_SLEEP_MS, `sleep 0.2 returned after ${elapsed} ms`);

  const pty = startBrowserPtyShell(
    session.runtime,
    "/usr/bin/bash",
    ["--norc", "--noprofile", "-i"],
    { TERMCAP: BASH_TERMCAP },
  );
  try {
    let cursor = await pty.waitFor(PROMPT_TEXT, 0);
    await pty.send(`(echo "pid=$BASHPID."; exec sleep ${LONG_SLEEP_SECONDS})\n`);
    const announced = await pty.waitForMatch(/pid=(\d+)\./, cursor);
    await waitForProcessName(session.runtime, announced.group, "sleep");
    await pty.send("\x03");
    cursor = await pty.waitFor(PROMPT_TEXT, announced.end);
    await pty.send("echo int=$?\n");
    cursor = await pty.waitFor("int=130", cursor);
    cursor = await pty.waitFor(PROMPT_TEXT, cursor);
    await pty.send("exit 0\n");
    const exitCode = await pty.waitForExit();
    assert(exitCode === 0, `bash PTY exited with ${exitCode}`);
  } finally {
    await pty.close();
  }
}

export const shellAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  {
    name: "bash arrays, pipefail, process substitution, pipelines, and interactive PTY job control",
    family: FAMILY.BASH,
    run: runBashAcceptance,
  },
  {
    name: "bash waits for sleep and ends it with SIGTERM and Ctrl-C",
    family: FAMILY.BASH,
    needs: [FAMILY.COREUTILS],
    run: runBashSleepAcceptance,
  },
  {
    name: "dash pipelines, subshells, >64 KiB heredoc, traps, exec, and interactive PTY",
    family: FAMILY.DASH,
    run: runDashAcceptance,
  },
];
