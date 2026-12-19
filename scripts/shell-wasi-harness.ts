import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { constants as osConstants, tmpdir } from "node:os"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import { defineProgramPackage, type ProgramCatalog } from "@waffle-os/runtime/programs"
import {
  runtimeBuildInputs,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
  type WasiBuildRecipe,
} from "@waffle-os/runtime/tooling"
import { RUNTIME_WORKER, runtimeWorkerUrl } from "../tools/family-runtime-helpers.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
/** Hang cap for the hook that compiles the guest and native fixtures; Bun's default is 5 s. */
export const FIXTURE_BUILD_TIMEOUT_MS = 120_000
const STEP_TIMEOUT_MS = 30_000
const PTY_STEP_TIMEOUT_MS = 25_000
const PTY_COLS = 80
const PTY_ROWS = 24
const HEREDOC_LARGE_BYTES = 8_192
const HEREDOC_HUGE_BYTES = 70_000
const MAX_BUFFER_BYTES = 8 * 1024 * 1024
const POLL_INTERVAL_MS = 15

export const EXIT_KIND = {
  EXITED: "exited",
  SIGNALED: "signaled",
  UNKNOWN: "unknown",
} as const

export type ShellExitStatus =
  | { readonly kind: typeof EXIT_KIND.EXITED; readonly code: number }
  | {
      readonly kind: typeof EXIT_KIND.SIGNALED
      readonly signal: number
      readonly name: NodeJS.Signals | null
    }
  | { readonly kind: typeof EXIT_KIND.UNKNOWN }

const CANONICAL_SIGNAL_NAMES: readonly NodeJS.Signals[] = [
  "SIGHUP",
  "SIGINT",
  "SIGQUIT",
  "SIGILL",
  "SIGTRAP",
  "SIGABRT",
  "SIGBUS",
  "SIGFPE",
  "SIGKILL",
  "SIGUSR1",
  "SIGSEGV",
  "SIGUSR2",
  "SIGPIPE",
  "SIGALRM",
  "SIGTERM",
  "SIGCHLD",
  "SIGCONT",
  "SIGSTOP",
  "SIGTSTP",
  "SIGTTIN",
  "SIGTTOU",
]

const SIGNAL_NAME_BY_NUMBER = new Map<number, NodeJS.Signals>()
for (const signalName of CANONICAL_SIGNAL_NAMES) {
  const signalNumber = osConstants.signals[signalName]
  if (typeof signalNumber === "number") SIGNAL_NAME_BY_NUMBER.set(signalNumber, signalName)
}

export const SHELL_PROMPT = "probe> "
/** A check that counts writes repeats this often, because a late reader can hide a split once. */
const REDRAW_REPEATS = 5
export const BASH_TERMCAP = "xterm|probe:co#80:li#24:am:ce=\\E[K:up=\\E[A:le=^H:cl=\\E[H\\E[2J:"

export interface ShellDifferentialCase {
  readonly name: string
  readonly script: string
}

export interface ShellRunOutcome {
  readonly exit: ShellExitStatus
  readonly stdout: string
  readonly stderr: string
}

export interface BuiltShellFixtures {
  readonly root: string
  readonly nativeBinDir: string
  readonly nativeFixturePath: string
  readonly fixtureWasmUrl: URL
  readonly cleanup: () => void
}

const FIXTURE_C_SOURCE = String.raw`#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int ends_with(const char *str, const char *suffix) {
  size_t len = strlen(str);
  size_t slen = strlen(suffix);
  return len >= slen && strcmp(str + len - slen, suffix) == 0;
}

static int copy_stream(FILE *in) {
  unsigned char buf[8192];
  size_t n;
  while ((n = fread(buf, 1, sizeof(buf), in)) > 0) {
    if (fwrite(buf, 1, n, stdout) != n) return 1;
  }
  return ferror(in) ? 1 : 0;
}

static int run_cat(int argc, char **argv, int start) {
  if (start >= argc) return copy_stream(stdin);
  for (int i = start; i < argc; i++) {
    FILE *fp = strcmp(argv[i], "-") == 0 ? stdin : fopen(argv[i], "rb");
    if (!fp) {
      perror(argv[i]);
      return 1;
    }
    int rc = copy_stream(fp);
    if (fp != stdin) fclose(fp);
    if (rc != 0) return rc;
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc > 0 && (strcmp(argv[0], "cat") == 0 || ends_with(argv[0], "/cat"))) {
    return run_cat(argc, argv, 1);
  }
  if (argc < 2) return 0;
  if (strcmp(argv[1], "emit") == 0) {
    char chunk[4096];
    memset(chunk, 'X', sizeof(chunk));
    for (int i = 0; i < 32; i++) {
      if (fwrite(chunk, 1, sizeof(chunk), stdout) != sizeof(chunk)) return 1;
    }
    return 0;
  }
  if (strcmp(argv[1], "count") == 0) {
    unsigned char buf[8192];
    size_t total = 0;
    size_t n;
    while ((n = fread(buf, 1, sizeof(buf), stdin)) > 0) total += n;
    printf("%zu\n", total);
    return 0;
  }
  if (strcmp(argv[1], "cat") == 0) {
    return run_cat(argc, argv, 2);
  }
  printf("%s\n", argv[1]);
  return 0;
}
`

export const COMMON_POSIX_SHELL_CASES: readonly ShellDifferentialCase[] = [
  { name: "two", script: "printf 'alpha\\n' | { read x; echo \"got:$x\"; }" },
  {
    name: "three",
    script: 'echo fish | { read x; echo "$x! "; } | { read x; echo "[$x]"; }',
  },
  {
    name: "redirect",
    script: 'echo saved | { read x; echo "file=$x"; } >out; read line <out; echo "$line"',
  },
  { name: "bigpipe", script: "fixture emit | fixture count" },
  { name: "sub", script: "echo start; (echo sub); echo end" },
  { name: "nested", script: "(echo out; (echo in); echo out); echo root" },
  { name: "isolation", script: "v=p; (v=c; echo $v); echo $v" },
  { name: "substitution", script: "x=$(echo one; echo two); printf '<%s>\\n' \"$x\"" },
  { name: "ticks", script: "x=`echo tick`; echo $x" },
  { name: "small", script: "fixture count <<'EOF'\nxxxxxxxxxxxx\nEOF\n" },
  {
    name: "large",
    script: `fixture count <<'EOF'\n${"x".repeat(HEREDOC_LARGE_BYTES)}\nEOF\n`,
  },
  {
    name: "huge",
    script: `fixture count <<'EOF'\n${"x".repeat(HEREDOC_HUGE_BYTES)}\nEOF\n`,
  },
  { name: "bsmall", script: "read x <<'EOF'\nabc\nEOF\necho ${#x}" },
  { name: "status", script: "false; echo $?; (exit 42); echo $?" },
  { name: "errexit", script: "set -e; echo A; false; echo B" },
  { name: "boolean", script: "false && echo fail || echo good; true || echo bad" },
  { name: "ret", script: "f() { return 34; }; f; echo $?" },
  { name: "exit", script: "exit 17" },
  { name: "trapexit", script: "trap 'echo bye:$?' EXIT; exit 9" },
  { name: "interrupt", script: "trap 'echo caught' INT; kill -INT $$; echo live" },
  { name: "term", script: "trap 'echo term' TERM; kill -TERM $$; echo live" },
  { name: "background", script: "(exit 23) & pid=$!; wait $pid; echo waited:$?" },
  { name: "bgpipe", script: "(echo abc | { read x; echo $x; }) & wait $!; echo done:$?" },
  { name: "path", script: "fixture via-path; echo status:$?" },
  { name: "absolute", script: "$FIX absolute; echo status:$?" },
  { name: "exec", script: "exec fixture replaced; echo impossible" },
  { name: "lookup", script: 'command -v fixture | { read f; echo "${f##*/}"; }' },
]

export const BASH_SPECIFIC_SHELL_CASES: readonly ShellDifferentialCase[] = [
  { name: "array", script: 'a=(one "two three" four); echo "${#a[@]}:${a[1]}"' },
  { name: "assoc", script: 'declare -A m=([k]=val); echo "${m[k]}"' },
  { name: "pattern", script: "[[ hello123 == he*3 ]] && echo match" },
  {
    name: "regex",
    script: '[[ "hello123" =~ ([a-z]+)([0-9]+) ]] && echo "${BASH_REMATCH[1]}:${BASH_REMATCH[2]}"',
  },
  { name: "pipefail", script: "set -o pipefail; false | true" },
  {
    name: "func",
    script: 'x=9; f() { local x=2; ((x+=3)); echo "$((x*2))"; }; f; echo "$x"; echo {1..5}',
  },
  { name: "psin", script: "cat <(echo hi)" },
  { name: "psread", script: 'read -r word < <(echo hi); echo "read:$?:$word"' },
  { name: "psout", script: 'echo hi > >(cat); wait "$!"' },
  { name: "string", script: 'cat <<< "hello world"' },
  { name: "psname", script: "printf '%s\\n' <(echo hi)" },
  { name: "builtinstr", script: 'read -r line <<< "hello world"; echo "$line"' },
]

export function createShellTestRuntime(): Runtime {
  return createRuntime({
    workers: {
      fs: runtimeWorkerUrl(RUNTIME_WORKER.FS),
      processOwner: runtimeWorkerUrl(RUNTIME_WORKER.PROCESS_OWNER),
      preview1: runtimeWorkerUrl(RUNTIME_WORKER.PREVIEW1),
      notification: runtimeWorkerUrl(RUNTIME_WORKER.NOTIFICATION),
    },
    filesystem: { storage: "memory" },
    observeOperations: true,
  })
}

/** Compiles one C test program against the pinned WASI sysroot. */
export function compileShellTestGuest(source: string, output: string): void {
  const recipe: WasiBuildRecipe = {
    root: REPO_ROOT,
    target: wasiTarget,
    waffle: runtimeBuildInputs().root,
  }
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const [sysrootCmd, sysrootArgs] = wasiSysrootCommand(recipe)
  execFileSync(sysrootCmd, sysrootArgs, { cwd: REPO_ROOT, stdio: "inherit" })
  const args = [
    `--target=${config.target}`,
    `--sysroot=${config.sysroot}`,
    "-O2",
    "-Wl,--max-memory=268435456",
    source,
    "-o",
    output,
  ].concat(config.cFlags, config.cLinkFlags)
  execFileSync(config.linker, args, { stdio: "inherit" })
}

export function buildShellTestFixtures(): BuiltShellFixtures {
  const parent = process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir()
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, "waffle-shell-fixtures-"))
  const cleanup = () => {
    rmSync(root, { recursive: true, force: true })
  }
  try {
    const sourcePath = resolve(root, "fixture.c")
    const nativeBinDir = resolve(root, "native-bin")
    const nativeFixturePath = resolve(nativeBinDir, "fixture")
    const nativeCatPath = resolve(nativeBinDir, "cat")
    const fixtureWasmPath = resolve(root, "fixture.wasm")
    mkdirSync(nativeBinDir, { recursive: true })
    writeFileSync(sourcePath, FIXTURE_C_SOURCE)

    compileShellTestGuest(sourcePath, fixtureWasmPath)
    execFileSync("cc", ["-O2", sourcePath, "-o", nativeFixturePath], { stdio: "inherit" })
    chmodSync(nativeFixturePath, 0o755)
    execFileSync("ln", ["-sf", nativeFixturePath, nativeCatPath])

    return {
      root,
      nativeBinDir,
      nativeFixturePath,
      fixtureWasmUrl: pathToFileURL(fixtureWasmPath),
      cleanup,
    }
  } catch (error) {
    cleanup()
    throw error
  }
}

export function makeShellFixturePackage(fixtures: BuiltShellFixtures): ProgramCatalog {
  return defineProgramPackage({
    name: "shell-test-fixtures",
    programs: [
      {
        path: "/bin/fixture",
        aliases: ["/usr/bin/fixture", "/bin/cat", "/usr/bin/cat"],
        wasm: fixtures.fixtureWasmUrl,
      },
    ],
  })
}

function signalNameForNumber(signal: number): NodeJS.Signals | null {
  const canonical = SIGNAL_NAME_BY_NUMBER.get(signal)
  if (canonical !== undefined) return canonical
  for (const [name, num] of Object.entries(osConstants.signals)) {
    if (num === signal) return name as NodeJS.Signals
  }
  return null
}

function signalNumberForName(signal: NodeJS.Signals): number {
  const num = osConstants.signals[signal]
  assert.ok(typeof num === "number", `Unknown POSIX signal name: ${signal}`)
  return num
}

export function waffleExitStatus(
  exit:
    | { readonly kind: "exited"; readonly code: number }
    | { readonly kind: "signaled"; readonly code: number }
    | { readonly kind: string; readonly code?: number }
    | null
    | undefined,
): ShellExitStatus {
  if (!exit) return { kind: EXIT_KIND.UNKNOWN }
  if (exit.kind === EXIT_KIND.EXITED && typeof exit.code === "number") {
    return { kind: EXIT_KIND.EXITED, code: exit.code }
  }
  if (exit.kind === EXIT_KIND.SIGNALED && typeof exit.code === "number") {
    return {
      kind: EXIT_KIND.SIGNALED,
      signal: exit.code,
      name: signalNameForNumber(exit.code),
    }
  }
  return { kind: EXIT_KIND.UNKNOWN }
}

export function nativeExitStatus(
  status: number | null,
  signal: NodeJS.Signals | null,
): ShellExitStatus {
  if (signal !== null) {
    return {
      kind: EXIT_KIND.SIGNALED,
      signal: signalNumberForName(signal),
      name: signal,
    }
  }
  if (status !== null) return { kind: EXIT_KIND.EXITED, code: status }
  return { kind: EXIT_KIND.UNKNOWN }
}

export function runNativeShellCase(
  nativeShellPath: string,
  fixtures: BuiltShellFixtures,
  script: string,
  extraEnv: Readonly<Record<string, string>> = {},
): ShellRunOutcome {
  const work = mkdtempSync(resolve(fixtures.root, "native-case-"))
  try {
    const result = spawnSync(nativeShellPath, ["-c", script], {
      cwd: work,
      env: {
        HOME: work,
        TERM: "xterm",
        LC_ALL: "C",
        PATH: `${fixtures.nativeBinDir}:/usr/bin:/bin`,
        FIX: fixtures.nativeFixturePath,
        ...extraEnv,
      },
      timeout: STEP_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
      encoding: "utf8",
    })
    assert.equal(result.error, undefined, `Native shell error: ${String(result.error)}`)
    const exit = nativeExitStatus(result.status, result.signal)
    return { exit, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export async function runWaffleShellCase(
  runtime: Runtime,
  shellPath: string,
  script: string,
  workDir: string,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<ShellRunOutcome> {
  await runtime.filesystem.mkdirp(workDir)
  const run = await runtime.run(shellPath, ["-c", script], {
    cwd: workDir,
    env: {
      HOME: "/",
      TERM: "xterm",
      LC_ALL: "C",
      PATH: "/bin:/usr/bin",
      FIX: "/bin/fixture",
      ...extraEnv,
    },
    deadlineMs: STEP_TIMEOUT_MS,
    stdout: { limitBytes: MAX_BUFFER_BYTES },
    stderr: { limitBytes: MAX_BUFFER_BYTES },
  })
  assert.equal(run.stopRequested, undefined, `Waffle shell stopped: ${String(run.stopRequested)}`)
  assert.equal(run.stdout.truncated, false, "Waffle stdout truncated")
  assert.equal(run.stderr.truncated, false, "Waffle stderr truncated")
  return {
    exit: waffleExitStatus(run.exit),
    stdout: Buffer.from(run.stdout.bytes).toString("utf8"),
    stderr: Buffer.from(run.stderr.bytes).toString("utf8"),
  }
}

export interface InteractivePtySession {
  readonly send: (text: string) => Promise<void>
  readonly output: () => string
  readonly waitFor: (
    needle: string | RegExp,
    fromIndex?: number,
    timeoutMs?: number,
  ) => Promise<number>
  /**
   * How many terminal writes the output from `start` to `end` arrived in. A late reader can get
   * several writes at once, so this can be too low, but one short write never arrives in pieces.
   */
  readonly writesBetween: (start: number, end: number) => number
  readonly waitForExit: (timeoutMs?: number) => Promise<ShellExitStatus>
  readonly close: () => Promise<void>
}

interface PtyTranscriptState {
  transcript: string
  /** Where each chunk the terminal delivered ends in the transcript. */
  readonly chunkEnds: number[]
  readDone: boolean
}

type WaffleTerminal = ReturnType<Runtime["openTerminal"]>
type WaffleProcess = ReturnType<Runtime["spawn"]>

async function readTerminalChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  state: PtyTranscriptState,
): Promise<void> {
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    state.transcript += decoder.decode(next.value, { stream: true })
    state.chunkEnds.push(state.transcript.length)
  }
  state.transcript += decoder.decode()
}

function countChunksBetween(chunkEnds: readonly number[], start: number, end: number): number {
  return chunkEnds.filter((chunkEnd, index) => {
    const chunkStart = index === 0 ? 0 : chunkEnds[index - 1]!
    return chunkStart < end && chunkEnd > start
  }).length
}

async function drainTerminalOutput(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  state: PtyTranscriptState,
): Promise<void> {
  try {
    await readTerminalChunks(reader, decoder, state)
  } finally {
    state.readDone = true
  }
}

async function writeTerminalInput(
  terminal: WaffleTerminal,
  encoder: TextEncoder,
  text: string,
): Promise<void> {
  const bytes = encoder.encode(text)
  let offset = 0
  while (offset < bytes.byteLength) {
    const written = terminal.write(bytes.subarray(offset))
    if (written > 0) {
      offset += written
      continue
    }
    await terminal.writable()
  }
}

function findOutputMatchEnd(slice: string, needle: string | RegExp): number {
  if (typeof needle === "string") {
    const found = slice.indexOf(needle)
    return found === -1 ? -1 : found + needle.length
  }
  const match = needle.exec(slice)
  return match ? match.index + match[0].length : -1
}

async function waitForTranscriptMatch(
  state: PtyTranscriptState,
  needle: string | RegExp,
  fromIndex: number,
  timeoutMs: number,
): Promise<number> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const slice = state.transcript.slice(fromIndex)
    const matchEnd = findOutputMatchEnd(slice, needle)
    if (matchEnd !== -1) return fromIndex + matchEnd
    if (Date.now() > deadline || state.readDone) {
      throw new Error(
        `Timed out waiting for ${String(needle)} in PTY output (from=${fromIndex}, done=${state.readDone}): ${JSON.stringify(slice)}`,
      )
    }
    await Bun.sleep(POLL_INTERVAL_MS)
  }
}

async function awaitPtyExit(
  proc: WaffleProcess,
  terminal: WaffleTerminal,
  pump: Promise<void>,
  state: PtyTranscriptState,
  timeoutMs: number,
): Promise<ShellExitStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for PTY shell exit: ${JSON.stringify(state.transcript)}`))
    }, timeoutMs)
  })
  try {
    const result = await Promise.race([proc.result, timeout])
    terminal.close()
    await pump.catch(() => undefined)
    return waffleExitStatus(result.exit)
  } finally {
    clearTimeout(timer)
  }
}

export function startWafflePtyShell(
  runtime: Runtime,
  shellPath: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): InteractivePtySession {
  const terminal = runtime.openTerminal({ cols: PTY_COLS, rows: PTY_ROWS })
  const reader = terminal.output.getReader()
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const state: PtyTranscriptState = { transcript: "", chunkEnds: [], readDone: false }
  const pump = drainTerminalOutput(reader, decoder, state)

  const proc = runtime.spawn(shellPath, Array.from(args), {
    cwd: "/",
    env: {
      HOME: "/",
      TERM: "xterm",
      LC_ALL: "C",
      PATH: "/bin:/usr/bin",
      FIX: "/bin/fixture",
      PS1: SHELL_PROMPT,
      ...env,
    },
    terminal,
    deadlineMs: PTY_STEP_TIMEOUT_MS * 3,
  })

  return {
    send: (text) => writeTerminalInput(terminal, encoder, text),
    output: () => state.transcript,
    waitFor: (needle, fromIndex = 0, timeoutMs = PTY_STEP_TIMEOUT_MS) =>
      waitForTranscriptMatch(state, needle, fromIndex, timeoutMs),
    writesBetween: (start, end) => countChunksBetween(state.chunkEnds, start, end),
    waitForExit: (timeoutMs = PTY_STEP_TIMEOUT_MS) =>
      awaitPtyExit(proc, terminal, pump, state, timeoutMs),
    close: async () => {
      await proc.kill().catch(() => undefined)
      terminal.close()
      await reader.cancel().catch(() => undefined)
      await pump.catch(() => undefined)
    },
  }
}

/** Presses Enter a few times and counts the writes each new prompt took. */
export async function countPromptWrites(pty: InteractivePtySession): Promise<number[]> {
  const counts: number[] = []
  let cursor = await pty.waitFor(SHELL_PROMPT, 0)
  for (let repeat = 0; repeat < REDRAW_REPEATS; repeat += 1) {
    await pty.send("\n")
    cursor = await pty.waitFor(SHELL_PROMPT, cursor)
    counts.push(pty.writesBetween(cursor - SHELL_PROMPT.length, cursor))
  }
  return counts
}

/** Types a line, has the shell redraw it with Ctrl-L and counts the writes each redraw took. */
export async function countLineRedrawWrites(pty: InteractivePtySession): Promise<number[]> {
  const line = "echo hi"
  const counts: number[] = []
  const typedFrom = pty.output().length
  await pty.send(line)
  let cursor = await pty.waitFor(line, typedFrom)
  for (let repeat = 0; repeat < REDRAW_REPEATS; repeat += 1) {
    const redrawFrom = cursor
    await pty.send("\x0c")
    cursor = await pty.waitFor(`${SHELL_PROMPT}${line}`, cursor)
    counts.push(pty.writesBetween(redrawFrom, cursor))
  }
  return counts
}
