import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { BootOutcomeKind, createRuntime, PowerAction, type Runtime } from "@waffle-os/runtime"
import {
  defineProgramPackage,
  installPrograms,
  type PreparedReceipt,
} from "@waffle-os/runtime/programs"
import {
  ForkProfileMode,
  runtimeBuildInputs,
  stageProgram,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
  type WasiBuildRecipe,
} from "@waffle-os/runtime/tooling"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"

setDefaultTimeout(60_000)

const PACKAGE_ROOT = resolve(import.meta.dirname, "..")
const WORKSPACE_ROOT = resolve(PACKAGE_ROOT, "../..")
const INIT_WASM = resolve(PACKAGE_ROOT, "dist/init.wasm")
const INIT_DERIVATION = resolve(PACKAGE_ROOT, "dist/init-program.json")

const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()

const EXIT_KIND = {
  EXITED: "exited",
} as const

/** The WASI numbers that Waffle's libc puts in errno. */
const ERRNO = {
  EAGAIN: 6,
  ENOENT: 44,
} as const

const LOCAL_OP = {
  ACCEPTED: "accepted",
  REPLY: "reply",
  RECEIVE: "receive",
  SEND: "send",
  CLOSE: "close",
} as const

type LocalEvent =
  | {
      readonly op: typeof LOCAL_OP.ACCEPTED
      readonly client: number
      readonly credentials: { readonly pid: number; readonly uid: number; readonly gid: number }
      readonly generation?: number
    }
  | {
      readonly op: typeof LOCAL_OP.REPLY
      readonly id: number
      readonly errno: number
      readonly data?: Uint8Array
    }

const PROBE_GUEST_C = `
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static volatile sig_atomic_t saw_term = 0;
static void on_term(int sig) { (void)sig; saw_term = 1; }

static int check_leaked_fds(void) {
  int leaked = 0;
  for (int fd = 4; fd < 32; fd++) {
    if (fcntl(fd, F_GETFD) != -1 || errno != EBADF) {
      printf("LEAKED_FD=%d\\n", fd);
      leaked++;
    }
  }
  return leaked;
}

static void run_console_probe(void) {
  pid_t me = getpid();
  pid_t ppid = getppid();
  pid_t pgrp = tcgetpgrp(0);
  int leaked = check_leaked_fds();
  printf("PROBE pid=%d ppid=%d tcgetpgrp=%d leaked=%d env=%s\\n",
         (int)me, (int)ppid, (int)pgrp, leaked,
         getenv("INIT_TEST_VAR") ? getenv("INIT_TEST_VAR") : "");
  fflush(stdout);
  if (me <= 1 || ppid != 1 || pgrp != me || leaked != 0) _exit(10);

  // Spawn an intermediate child that forks an orphan grandchild and exits immediately.
  pid_t mid = fork();
  if (mid == 0) {
    pid_t grand = fork();
    if (grand == 0) {
      // Wait briefly until mid exits and kernel reparents us to PID 1.
      for (int i = 0; i < 100 && getppid() != 1; i++) usleep(10000);
      int fd = open("/tmp/orphan.txt", O_WRONLY | O_CREAT | O_TRUNC, 0644);
      if (fd >= 0) {
        char buf[64];
        int n = snprintf(buf, sizeof(buf), "orphan_pid=%d orphan_ppid=%d\\n", (int)getpid(), (int)getppid());
        if (n > 0) (void)write(fd, buf, (size_t)n);
        close(fd);
      }
      _exit(0);
    }
    _exit(0);
  }
  int status = 0;
  (void)waitpid(mid, &status, 0);

  // Wait for orphan marker file so we know the orphan exited and PID 1 can reap it.
  struct stat st;
  for (int i = 0; i < 200; i++) {
    if (stat("/tmp/orphan.txt", &st) == 0 && st.st_size > 0) break;
    usleep(10000);
  }
  printf("ORPHAN_DONE\\n");
  fflush(stdout);
  // Keep alive waiting for extra-tty / shutdown test commands via stdin line or signal.
  char line[64];
  while (fgets(line, sizeof(line), stdin)) {
    if (strncmp(line, "ping", 4) == 0) {
      printf("PONG pid=%d\\n", (int)getpid());
      fflush(stdout);
    } else if (strncmp(line, "exit", 4) == 0) {
      _exit(0);
    }
  }
  _exit(0);
}

static void run_extra_tty_probe(void) {
  pid_t me = getpid();
  pid_t pgrp = tcgetpgrp(0);
  int leaked = check_leaked_fds();
  printf("EXTRA pid=%d tcgetpgrp=%d leaked=%d\\n", (int)me, (int)pgrp, leaked);
  fflush(stdout);
  if (pgrp != me || leaked != 0) _exit(11);
  char line[64];
  if (fgets(line, sizeof(line), stdin)) {
    printf("EXTRA_ECHO=%s", line);
    fflush(stdout);
  }
  _exit(0);
}

static void run_stubborn_shutdown_probe(const char *power_bin) {
  // Spawn a SIGTERM-ignoring child so PID 1 must escalate SIGTERM -> SIGKILL.
  pid_t stubborn = fork();
  if (stubborn == 0) {
    (void)setsid();
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_term;
    sigaction(SIGTERM, &sa, NULL);
    int fd = open("/tmp/stubborn.ready", O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd >= 0) { (void)write(fd, "ok\\n", 3); close(fd); }
    int wrote_term = 0;
    for (;;) {
      if (saw_term && !wrote_term) {
        int tf = open("/tmp/stubborn.sigterm", O_WRONLY | O_CREAT | O_TRUNC, 0644);
        if (tf >= 0) { (void)write(tf, "term\\n", 5); close(tf); }
        wrote_term = 1;
      }
      usleep(20000);
    }
  }
  struct stat st;
  for (int i = 0; i < 200; i++) {
    if (stat("/tmp/stubborn.ready", &st) == 0) break;
    usleep(10000);
  }
  char *const argv[] = { (char *)power_bin, NULL };
  execv(power_bin, argv);
  _exit(126);
}

// Starts children until fork fails, so that PID 1 cannot fork either.
static void run_full_probe(void) {
  for (;;) {
    pid_t child = fork();
    if (child < 0) break;
    if (child == 0) for (;;) pause();
  }
  printf("FULL errno=%d\\n", errno);
  fflush(stdout);
  for (;;) pause();
}

static void write_marker(const char *path, const char *text) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) return;
  (void)write(fd, text, strlen(text));
  close(fd);
}

static void wait_for_term(void) {
  signal(SIGTERM, on_term);
  write_marker("/tmp/job.ready", "ok\\n");
  while (!saw_term) usleep(5000);
}

// Handles SIGTERM, then needs a moment, and reports whether its shell was hung up meanwhile.
static void finish_slowly(void) {
  struct stat st;
  wait_for_term();
  for (int i = 0; i < 80; i++) usleep(10000);
  write_marker("/tmp/job.done", stat("/tmp/shell.hup", &st) == 0 ? "shell first\\n" : "job first\\n");
  _exit(0);
}

static void run_job(const char *job) {
  if (strcmp(job, "slow") == 0) finish_slowly();
  if (strcmp(job, "ignores-hup") == 0) {
    signal(SIGHUP, SIG_IGN);
    finish_slowly();
  }
  if (strcmp(job, "stopped") == 0) {
    // Its handler can't run until SIGCONT, so SIGTERM stays pending.
    signal(SIGTERM, on_term);
    raise(SIGSTOP);
    for (;;) pause();
  }
  // Ignores everything it can.
  signal(SIGHUP, SIG_IGN);
  signal(SIGTERM, SIG_IGN);
  write_marker("/tmp/job.ready", "ok\\n");
  for (;;) usleep(20000);
}

static volatile sig_atomic_t hangups_to_miss = 0;
static void on_hup(int sig) {
  (void)sig;
  if (hangups_to_miss-- > 0) return;
  write_marker("/tmp/shell.hup", "hup\\n");
  _exit(0);
}

// What an interactive shell does with signals: ignores SIGTERM, leaves on SIGHUP.
static void run_idle_shell(void) {
  const char *job = getenv("SHELL_JOB");
  if (job && strcmp(job, "misses-hangup") == 0) {
    hangups_to_miss = 1;
    job = NULL;
  }
  signal(SIGTERM, SIG_IGN);
  signal(SIGHUP, on_hup);
  if (job) {
    pid_t pid = fork();
    if (pid == 0) {
      signal(SIGHUP, SIG_DFL);
      setpgid(0, 0);
      run_job(job);
    }
    struct stat st;
    int status = 0;
    while (stat("/tmp/job.ready", &st) != 0 && !WIFSTOPPED(status)) {
      status = 0;
      if (waitpid(pid, &status, WNOHANG | WUNTRACED) <= 0) usleep(5000);
    }
  }
  printf("SHELL_READY\\n");
  fflush(stdout);
  while (waitpid(-1, NULL, 0) > 0) {}
  for (;;) pause();
}

int main(int argc, char **argv) {
  if (strcmp(argv[0], "/usr/bin/bash") == 0 && (argc < 2 || argv[1][0] == '-')) {
    run_idle_shell();
    return 0;
  }
  if (argc >= 2 && strcmp(argv[1], "slow") == 0) {
    finish_slowly();
    return 0;
  }
  if (argc >= 2 && strcmp(argv[1], "full") == 0) {
    run_full_probe();
    return 0;
  }
  if (argc >= 2 && strcmp(argv[1], "extra") == 0) {
    run_extra_tty_probe();
    return 0;
  }
  if (argc >= 3 && strcmp(argv[1], "stubborn") == 0) {
    run_stubborn_shutdown_probe(argv[2]);
    return 0;
  }
  run_console_probe();
  return 0;
}
`

let cachedProbeArtifact:
  | Promise<{ readonly bytes: Uint8Array; readonly receipt: PreparedReceipt }>
  | undefined

function extractPreparedReceipt(derivation: {
  readonly operations: readonly {
    readonly operation?: string
    readonly receipt?: PreparedReceipt
  }[]
}): PreparedReceipt {
  const receipt = derivation.operations.find(
    (entry) => entry.operation === "wafflify-process",
  )?.receipt
  if (!receipt) throw new Error("Missing wafflify-process receipt in derivation")
  return receipt
}

function loadInitPackage() {
  const bytes = new Uint8Array(readFileSync(INIT_WASM))
  const derivation = JSON.parse(readFileSync(INIT_DERIVATION, "utf8")) as {
    readonly operations: readonly {
      readonly operation?: string
      readonly receipt?: PreparedReceipt
    }[]
  }
  return defineProgramPackage({
    name: "init",
    programs: [
      {
        path: "/sbin/init",
        aliases: [
          "/sbin/reboot",
          "/sbin/poweroff",
          "/sbin/halt",
          "/usr/bin/reboot",
          "/usr/bin/poweroff",
          "/usr/bin/halt",
          "/usr/bin/sync",
        ],
        prepared: extractPreparedReceipt(derivation),
        source: async () => bytes,
      },
    ],
  })
}

async function compileProbeGuest(): Promise<{
  readonly bytes: Uint8Array
  readonly receipt: PreparedReceipt
}> {
  if (cachedProbeArtifact) return cachedProbeArtifact
  cachedProbeArtifact = (async () => {
    const recipe: WasiBuildRecipe = {
      root: WORKSPACE_ROOT,
      target: wasiTarget,
      waffle: runtimeBuildInputs().root,
    }
    const config = wasiBuildConfiguration(recipe, {
      profile: true,
      forkProfile: ForkProfileMode.Continuation,
    })
    const [sysrootCmd, sysrootArgs] = wasiSysrootCommand(recipe)
    execFileSync(sysrootCmd, sysrootArgs, { cwd: WORKSPACE_ROOT, stdio: "inherit" })

    const scratch = mkdtempSync(join(tmpdir(), "waffle-init-probe-"))
    try {
      const srcPath = join(scratch, "probe.c")
      const rawPath = join(scratch, "probe-raw.wasm")
      const stagedPath = join(scratch, "probe.wasm")
      writeFileSync(srcPath, PROBE_GUEST_C, "utf8")
      execFileSync(
        config.linker,
        [
          `--target=${wasiTarget}`,
          `--sysroot=${config.sysroot}`,
          "-Oz",
          "-D_WASI_EMULATED_SIGNAL",
          "-D_WASI_EMULATED_GETPID",
        ].concat(
          config.cFlags,
          [srcPath, "-o", rawPath, "-Wl,--max-memory=268435456"],
          config.cLinkFlags,
          ["-lwasi-emulated-signal", "-lwasi-emulated-getpid"],
        ),
        { cwd: scratch, stdio: "inherit" },
      )
      const derivation = await withPinnedProgramPreparation((prepare) =>
        stageProgram(
          rawPath,
          stagedPath,
          {
            sdk: config.sdk,
            profile: "shared",
            target: wasiTarget,
            forkProfile: ForkProfileMode.Continuation,
          },
          undefined,
          {
            prepare: prepare(basename(stagedPath, ".wasm")),
            emitReferences: false,
            ...(process.env.WASM_OPT ? { optimizerExecutable: process.env.WASM_OPT } : {}),
          },
        ),
      )
      return {
        bytes: new Uint8Array(readFileSync(stagedPath)),
        receipt: extractPreparedReceipt(
          derivation as unknown as {
            readonly operations: readonly {
              readonly operation?: string
              readonly receipt?: PreparedReceipt
            }[]
          },
        ),
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })()
  return cachedProbeArtifact
}

function startConsoleCollector(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  let text = ""
  let closed = false
  const done = (async () => {
    try {
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        text += DECODER.decode(next.value, { stream: true })
      }
      text += DECODER.decode()
    } finally {
      closed = true
    }
  })()

  async function waitFor(needle: string, timeoutMs = 15_000): Promise<string> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (text.includes(needle)) return text
      if (closed || Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${JSON.stringify(needle)} in console output: ${JSON.stringify(text)}`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  return { text: () => text, done, waitFor }
}

async function writeTerminal(
  terminal: { write(chunk: Uint8Array): number; writable(): Promise<void> },
  text: string,
): Promise<void> {
  const bytes = ENCODER.encode(text)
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

interface HostLifecycleEvent {
  readonly event: string
  readonly tty?: string
  readonly generation?: number
  readonly pid?: number
  readonly status?: number
  readonly error?: string
  readonly errno?: number
}

async function startMockLifecycleHost(runtime: Runtime, consoleGeneration: number) {
  await runtime.filesystem.mkdirp("/run")
  const dir = await runtime.filesystem.directoryHandle("/run")
  const network = await runtime.network()
  let listener: Awaited<ReturnType<typeof network.listenLocal>>
  try {
    listener = await network.listenLocal({
      directory: dir.handle,
      name: "waffle-host.sock",
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    })
  } finally {
    dir.release()
  }

  let nextId = 1
  const pending = new Map<number, (ev: Extract<LocalEvent, { op: "reply" }>) => void>()
  const events: HostLifecycleEvent[] = []
  let lifecycleClient: number | undefined
  let lifecyclePid: number | undefined
  let lifecycleGen: number | undefined
  let resolveRegistered!: () => void
  const registered = new Promise<void>((resolve) => {
    resolveRegistered = resolve
  })

  const callPort = (msg: Record<string, unknown>) =>
    new Promise<Extract<LocalEvent, { op: "reply" }>>((resolve) => {
      const id = nextId++
      pending.set(id, resolve)
      listener.port.postMessage({ id, ...msg })
    })

  const sendJson = async (client: number, payload: Record<string, unknown>) => {
    await callPort({
      op: LOCAL_OP.SEND,
      client,
      data: ENCODER.encode(`${JSON.stringify(payload)}\n`),
    })
  }

  const readLoop = async (client: number, pid: number, generation: number | undefined) => {
    let buffered = ""
    for (;;) {
      const reply = await callPort({ op: LOCAL_OP.RECEIVE, client, length: 4096, capacity: 0 })
      if (reply.errno !== 0 || !reply.data || reply.data.byteLength === 0) break
      buffered += DECODER.decode(reply.data, { stream: true })
      for (;;) {
        const nl = buffered.indexOf("\n")
        if (nl === -1) break
        const line = buffered.slice(0, nl)
        buffered = buffered.slice(nl + 1)
        const parsed = JSON.parse(line) as Record<string, unknown>
        if (parsed.role === "init-lifecycle") {
          lifecycleClient = client
          lifecyclePid = pid
          lifecycleGen = generation
          await sendJson(client, {
            ok: true,
            console: { tty: "/dev/console", generation: consoleGeneration },
          })
          resolveRegistered()
          continue
        }
        events.push(parsed as unknown as HostLifecycleEvent)
      }
    }
  }

  listener.port.onmessage = ({ data }: MessageEvent<LocalEvent>) => {
    if (data.op === LOCAL_OP.REPLY) {
      const resolve = pending.get(data.id)
      pending.delete(data.id)
      resolve?.(data)
      return
    }
    if (data.op === LOCAL_OP.ACCEPTED) {
      void readLoop(data.client, data.credentials.pid, data.generation)
    }
  }

  async function waitForEvent(
    predicate: (ev: HostLifecycleEvent) => boolean,
    timeoutMs = 15_000,
  ): Promise<HostLifecycleEvent> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const hit = events.find(predicate)
      if (hit) return hit
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for lifecycle event; got ${JSON.stringify(events)}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  return {
    registered,
    events,
    peer: () => ({ pid: lifecyclePid, generation: lifecycleGen }),
    sendCommand: async (payload: Record<string, unknown>) => {
      await registered
      if (lifecycleClient === undefined) throw new Error("Missing lifecycle client")
      await sendJson(lifecycleClient, payload)
    },
    sendCommandAndClose: async (payload: Record<string, unknown>) => {
      await registered
      if (lifecycleClient === undefined) throw new Error("Missing lifecycle client")
      const client = lifecycleClient
      await sendJson(client, payload)
      await callPort({ op: LOCAL_OP.CLOSE, client })
    },
    sendBatchAndClose: async (payloads: readonly Record<string, unknown>[]) => {
      await registered
      if (lifecycleClient === undefined) throw new Error("Missing lifecycle client")
      const client = lifecycleClient
      const combined = payloads.map((item) => `${JSON.stringify(item)}\n`).join("")
      await callPort({ op: LOCAL_OP.SEND, client, data: ENCODER.encode(combined) })
      await callPort({ op: LOCAL_OP.CLOSE, client })
    },
    waitForEvent,
    close: async () => {
      await listener.close()
      listener.port.close()
    },
  }
}

async function waitForOrphanReaped(runtime: Runtime, orphanPid: string): Promise<void> {
  const deadline = Date.now() + 5000
  for (;;) {
    const orphanProc = await runtime.filesystem
      .readText(`/proc/${orphanPid}/status`)
      .catch(() => undefined)
    if (orphanProc === undefined) return
    if (Date.now() > deadline) {
      throw new Error(`Orphan PID ${orphanPid} was not reaped: ${orphanProc}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function runPrimaryCloseNoRespawnCase(
  probe: { readonly bytes: Uint8Array; readonly receipt: PreparedReceipt },
  closeBeforeHangup: boolean,
): Promise<void> {
  const runtime = createRuntime({ filesystem: { storage: "memory" } })
  try {
    await installPrograms(runtime, [
      loadInitPackage(),
      defineProgramPackage({
        name: "probe",
        programs: [
          {
            path: "/usr/bin/probe",
            prepared: probe.receipt,
            source: async () => probe.bytes,
          },
        ],
      }),
    ])
    await runtime.filesystem.mkdirp("/etc")
    await runtime.filesystem.mkdirp("/tmp")
    await runtime.filesystem.writeFile(
      "/etc/init.toml",
      'version = 1\nshutdown_timeout_ms = 500\n[console]\ncommand = ["/usr/bin/probe"]\ncwd = "/tmp"\nrespawn = true\n',
    )
    const host = await startMockLifecycleHost(runtime, 1)
    try {
      const booted = await runtime.boot("/sbin/init")
      const primaryOut = startConsoleCollector(booted.console.output)
      await host.registered
      await primaryOut.waitFor("PROBE pid=")
      await host.waitForEvent(
        (ev) => ev.event === "tty-started" && ev.tty === "/dev/console" && ev.generation === 1,
      )

      const secondTerm = booted.openTerminal({ cols: 80, rows: 24 })
      const secondReady = await secondTerm.ready
      const secondOut = startConsoleCollector(secondTerm.output)
      await host.sendCommand({
        event: "open-tty",
        tty: secondReady.slavePath,
        generation: secondReady.generation,
      })
      await host.waitForEvent(
        (ev) =>
          ev.event === "tty-started" &&
          ev.tty === secondReady.slavePath &&
          ev.generation === secondReady.generation,
      )
      await secondOut.waitFor("PROBE pid=")

      if (closeBeforeHangup) {
        await host.sendCommand({ event: "close-tty", tty: "/dev/console", generation: 1 })
        await booted.console.closeAndDrain()
        await host.waitForEvent(
          (ev) => ev.event === "tty-exited" && ev.tty === "/dev/console" && ev.generation === 1,
        )
      } else {
        await booted.console.closeAndDrain()
        await host.waitForEvent(
          (ev) => ev.event === "tty-exited" && ev.tty === "/dev/console" && ev.generation === 1,
        )
        await host.sendCommand({ event: "close-tty", tty: "/dev/console", generation: 1 })
      }

      await new Promise((resolve) => setTimeout(resolve, 250))
      const primaryStarts = host.events.filter(
        (ev) => ev.event === "tty-started" && ev.tty === "/dev/console",
      )
      expect(primaryStarts).toHaveLength(1)

      // Second window must stay alive and responsive.
      await writeTerminal(secondTerm, "ping\n")
      await secondOut.waitFor("PONG pid=")

      await host.sendCommand({ event: "shutdown", mode: "poweroff", timeout_ms: 500 })
      const outcome = await booted.result
      await secondTerm.closeAndDrain()
      expect(outcome).toEqual({
        kind: BootOutcomeKind.POWER_ACTION,
        action: PowerAction.PowerOff,
      })
    } finally {
      await host.close()
    }
  } finally {
    await runtime.dispose()
  }
}

async function runTwoFrameEofCase(
  probe: { readonly bytes: Uint8Array; readonly receipt: PreparedReceipt },
  useLiveExtraPty: boolean,
): Promise<void> {
  const runtime = createRuntime({ filesystem: { storage: "memory" } })
  try {
    await installPrograms(runtime, [
      loadInitPackage(),
      defineProgramPackage({
        name: "probe",
        programs: [
          {
            path: "/usr/bin/probe",
            prepared: probe.receipt,
            source: async () => probe.bytes,
          },
        ],
      }),
    ])
    await runtime.filesystem.mkdirp("/etc")
    await runtime.filesystem.mkdirp("/tmp")
    await runtime.filesystem.writeFile(
      "/etc/init.toml",
      'version = 1\nshutdown_timeout_ms = 500\n[console]\ncommand = ["/usr/bin/probe"]\ncwd = "/tmp"\nrespawn = false\n',
    )
    const host = await startMockLifecycleHost(runtime, 1)
    try {
      const booted = await runtime.boot("/sbin/init")
      const consoleOut = startConsoleCollector(booted.console.output)
      await host.registered
      await consoleOut.waitFor("PROBE pid=")
      await host.waitForEvent((ev) => ev.event === "tty-started" && ev.tty === "/dev/console")

      const extraTerm = useLiveExtraPty ? booted.openTerminal({ cols: 80, rows: 24 }) : undefined
      const extraTarget = extraTerm
        ? await extraTerm.ready
        : { slavePath: "/dev/pts/998", generation: 998 }

      // Send open-tty + shutdown (halt) in ONE single write and immediately close the peer socket.
      await host.sendBatchAndClose([
        { event: "open-tty", tty: extraTarget.slavePath, generation: extraTarget.generation },
        { event: "shutdown", mode: "halt", timeout_ms: 500 },
      ])
      const outcome = await booted.result
      await consoleOut.done
      if (extraTerm) await extraTerm.closeAndDrain()
      expect(outcome).toEqual({
        kind: BootOutcomeKind.POWER_ACTION,
        action: PowerAction.Halt,
      })
    } finally {
      await host.close()
    }
  } finally {
    await runtime.dispose()
  }
}

/** Far longer than any of these programs needs, so a shutdown that waits it out is unmistakable. */
const LONG_TIMEOUT_MS = 30_000
const WELL_BEFORE_TIMEOUT_MS = 15_000
const SHORT_TIMEOUT_MS = 1_000

interface ShutdownOptions {
  readonly command: readonly string[]
  readonly job?: string
  /** Console text, or the path of a file, that says the programs are ready. */
  readonly ready: string
  readonly timeoutMs: number
  readonly secondTerminal?: boolean
}

async function fileExists(runtime: Runtime, path: string): Promise<boolean> {
  return (await runtime.filesystem.lookup(path)) !== undefined
}

async function waitForFile(runtime: Runtime, path: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!(await fileExists(runtime, path))) {
    if (Date.now() > deadline) throw new Error(`${path} never appeared`)
    await Bun.sleep(20)
  }
}

type Booted = Awaited<ReturnType<Runtime["boot"]>>
type LifecycleHost = Awaited<ReturnType<typeof startMockLifecycleHost>>

async function openSecondShell(booted: Booted, host: LifecycleHost, ready: string) {
  const terminal = booted.openTerminal({ cols: 80, rows: 24 })
  const { slavePath, generation } = await terminal.ready
  await host.sendCommand({ event: "open-tty", tty: slavePath, generation })
  await startConsoleCollector(terminal.output).waitFor(ready)
  return terminal
}

/** Power off once the programs are ready, and report how long that took. */
async function powerOffWhenReady(
  runtime: Runtime,
  host: LifecycleHost,
  options: ShutdownOptions,
): Promise<number> {
  const booted = await runtime.boot("/sbin/init")
  const consoleOut = startConsoleCollector(booted.console.output)
  const extra = options.secondTerminal
    ? await openSecondShell(booted, host, options.ready)
    : undefined
  if (options.ready.startsWith("/")) await waitForFile(runtime, options.ready)
  else await consoleOut.waitFor(options.ready)
  const started = performance.now()
  await host.sendCommand({ event: "shutdown", mode: "poweroff", timeout_ms: options.timeoutMs })
  const outcome = await booted.result
  const elapsedMs = performance.now() - started
  await consoleOut.done
  await extra?.closeAndDrain()
  expect(outcome).toEqual({
    kind: BootOutcomeKind.POWER_ACTION,
    action: PowerAction.PowerOff,
  })
  return elapsedMs
}

/** Boot `command` on the console, power off, and report what it left behind. */
async function shutDown(options: ShutdownOptions) {
  const probe = await compileProbeGuest()
  const runtime = createRuntime({ filesystem: { storage: "memory" } })
  let host: LifecycleHost | undefined
  try {
    await installPrograms(runtime, [
      loadInitPackage(),
      defineProgramPackage({
        name: "probe",
        programs: [
          {
            path: "/usr/bin/probe",
            aliases: ["/usr/bin/bash"],
            prepared: probe.receipt,
            source: async () => probe.bytes,
          },
        ],
      }),
    ])
    await runtime.filesystem.mkdirp("/etc")
    await runtime.filesystem.mkdirp("/tmp")
    const env = options.job ? `[env]\nSHELL_JOB = "${options.job}"\n` : ""
    await runtime.filesystem.writeFile(
      "/etc/init.toml",
      `version = 1\n[console]\ncommand = ${JSON.stringify(options.command)}\ncwd = "/"\nrespawn = false\n${env}`,
    )
    host = await startMockLifecycleHost(runtime, 1)
    return {
      elapsedMs: await powerOffWhenReady(runtime, host, options),
      shellHungUp: await fileExists(runtime, "/tmp/shell.hup"),
      job: await runtime.filesystem.readText("/tmp/job.done").catch(() => undefined),
    }
  } finally {
    await host?.close()
    await runtime.dispose()
  }
}

describe("init shutdown of interactive shells", () => {
  const shell = { command: ["/usr/bin/bash", "--login"], ready: "SHELL_READY" }

  test("hangs up idle shells at once, on every terminal", async () => {
    const one = await shutDown({ ...shell, timeoutMs: LONG_TIMEOUT_MS })
    expect(one.shellHungUp).toBe(true)
    expect(one.elapsedMs).toBeLessThan(WELL_BEFORE_TIMEOUT_MS)
    const two = await shutDown({ ...shell, timeoutMs: LONG_TIMEOUT_MS, secondTerminal: true })
    expect(two.shellHungUp).toBe(true)
    expect(two.elapsedMs).toBeLessThan(WELL_BEFORE_TIMEOUT_MS)
  })

  // Bash does this when the signal arrives while it draws its prompt.
  test("hangs up again when a shell misses the first SIGHUP", async () => {
    const result = await shutDown({
      ...shell,
      job: "misses-hangup",
      timeoutMs: LONG_TIMEOUT_MS,
    })
    expect(result.shellHungUp).toBe(true)
    expect(result.elapsedMs).toBeLessThan(WELL_BEFORE_TIMEOUT_MS)
  })

  test.each(["slow", "ignores-hup"])(
    "lets a shell's %s job finish its SIGTERM work before the hangup",
    async (job) => {
      const result = await shutDown({ ...shell, job, timeoutMs: LONG_TIMEOUT_MS })
      expect(result.job).toBe("job first\n")
      expect(result.shellHungUp).toBe(true)
      expect(result.elapsedMs).toBeLessThan(WELL_BEFORE_TIMEOUT_MS)
    },
  )

  test.each(["stubborn", "stopped"])(
    "gives a shell's %s job the whole timeout, then kills it",
    async (job) => {
      const result = await shutDown({ ...shell, job, timeoutMs: SHORT_TIMEOUT_MS })
      expect(result.shellHungUp).toBe(false)
      expect(result.elapsedMs).toBeGreaterThanOrEqual(SHORT_TIMEOUT_MS)
      expect(result.elapsedMs).toBeLessThan(WELL_BEFORE_TIMEOUT_MS)
    },
  )

  test("never hangs up a console program that is not an interactive shell", async () => {
    for (const command of [
      ["/usr/bin/probe", "slow"],
      ["/usr/bin/bash", "slow"],
    ]) {
      const result = await shutDown({
        command,
        ready: "/tmp/job.ready",
        timeoutMs: LONG_TIMEOUT_MS,
      })
      expect(result.job).toBe("job first\n")
    }
  })
})

describe("init WASI PID 1 integration", () => {
  test("refuses non-PID-1 invocation, validates /etc/init.toml, and runs sync(2)", async () => {
    const runtime = createRuntime({ filesystem: { storage: "memory" } })
    try {
      await installPrograms(runtime, [loadInitPackage()])
      await runtime.filesystem.mkdirp("/etc")
      await runtime.filesystem.writeFile(
        "/etc/init.toml",
        'version = 1\nshutdown_timeout_ms = 2000\n[console]\ncommand = ["/bin/sh"]\n',
      )
      await runtime.filesystem.writeFile("/etc/bad.toml", "version = 9\n")

      const nonPid1 = await runtime.run("/sbin/init", [])
      expect(nonPid1.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 1 })
      expect(DECODER.decode(nonPid1.stderr.bytes)).toContain("must be run as PID 1")

      const okCfg = await runtime.run("/sbin/init", ["--check-config", "/etc/init.toml"])
      expect(okCfg.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 0 })

      const badCfg = await runtime.run("/sbin/init", ["--check-config", "/etc/bad.toml"])
      expect(badCfg.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 1 })
      expect(DECODER.decode(badCfg.stderr.bytes)).toContain("unsupported init.toml version 9")

      const syncRes = await runtime.run("/usr/bin/sync", [])
      expect(syncRes.exit).toMatchObject({ kind: EXIT_KIND.EXITED, code: 0 })
    } finally {
      await runtime.dispose()
    }
  })

  test("emits tty-failed (never tty-started) on unavailable extra PTY and missing executable", async () => {
    const probe = await compileProbeGuest()

    // Case A: unavailable / closed extra PTY must emit tty-failed and never run on primary console.
    const runtimeA = createRuntime({ filesystem: { storage: "memory" } })
    try {
      await installPrograms(runtimeA, [
        loadInitPackage(),
        defineProgramPackage({
          name: "probe",
          programs: [
            {
              path: "/usr/bin/probe",
              prepared: probe.receipt,
              source: async () => probe.bytes,
            },
          ],
        }),
      ])
      await runtimeA.filesystem.mkdirp("/etc")
      await runtimeA.filesystem.mkdirp("/tmp")
      await runtimeA.filesystem.writeFile(
        "/etc/init.toml",
        'version = 1\nshutdown_timeout_ms = 500\n[console]\ncommand = ["/usr/bin/probe"]\ncwd = "/tmp"\nrespawn = false\n',
      )
      const host = await startMockLifecycleHost(runtimeA, 1)
      try {
        const booted = await runtimeA.boot("/sbin/init")
        const consoleOut = startConsoleCollector(booted.console.output)
        await host.registered
        await consoleOut.waitFor("PROBE pid=")
        await host.waitForEvent((ev) => ev.event === "tty-started" && ev.tty === "/dev/console")

        const closedTerm = booted.openTerminal({ cols: 80, rows: 24 })
        const closedReady = await closedTerm.ready
        await closedTerm.closeAndDrain()

        await host.sendCommand({
          event: "open-tty",
          tty: closedReady.slavePath,
          generation: closedReady.generation,
        })
        const closedFailed = await host.waitForEvent(
          (ev) =>
            ev.event === "tty-failed" &&
            ev.tty === closedReady.slavePath &&
            ev.generation === closedReady.generation,
        )
        expect(closedFailed.error).toBe(
          `open(${closedReady.slavePath}) failed: errno=${ERRNO.ENOENT}`,
        )
        expect(closedFailed.errno).toBe(ERRNO.ENOENT)
        expect(
          host.events.some(
            (ev) =>
              ev.event === "tty-started" &&
              ev.tty === closedReady.slavePath &&
              ev.generation === closedReady.generation,
          ),
        ).toBe(false)

        await host.sendCommand({ event: "open-tty", tty: "/dev/pts/999", generation: 999 })
        const missingTtyFailed = await host.waitForEvent(
          (ev) => ev.event === "tty-failed" && ev.tty === "/dev/pts/999" && ev.generation === 999,
        )
        expect(missingTtyFailed.error).toBe(`open(/dev/pts/999) failed: errno=${ERRNO.ENOENT}`)
        expect(missingTtyFailed.errno).toBe(ERRNO.ENOENT)

        // A terminal closed before its program started fails without a system call, so without an errno.
        await host.sendCommand({ event: "close-tty", tty: "/dev/pts/998", generation: 998 })
        await host.sendCommand({ event: "open-tty", tty: "/dev/pts/998", generation: 998 })
        const alreadyClosed = await host.waitForEvent(
          (ev) => ev.event === "tty-failed" && ev.tty === "/dev/pts/998" && ev.generation === 998,
        )
        expect(alreadyClosed).toEqual({
          event: "tty-failed",
          tty: "/dev/pts/998",
          generation: 998,
          error: "tty generation already closed",
        })

        // Confirm only the single primary PROBE ran on /dev/console (no fallback bleed-through).
        const probeHits = consoleOut.text().match(/PROBE pid=/g) ?? []
        expect(probeHits).toHaveLength(1)

        await host.sendCommand({ event: "shutdown", mode: "poweroff", timeout_ms: 500 })
        const outcome = await booted.result
        expect(outcome).toEqual({
          kind: BootOutcomeKind.POWER_ACTION,
          action: PowerAction.PowerOff,
        })
      } finally {
        await host.close()
      }
    } finally {
      await runtimeA.dispose()
    }

    // Case B: missing executable must emit tty-failed, never tty-started or tty-exited.
    const runtimeB = createRuntime({ filesystem: { storage: "memory" } })
    try {
      await installPrograms(runtimeB, [loadInitPackage()])
      await runtimeB.filesystem.mkdirp("/etc")
      await runtimeB.filesystem.writeFile(
        "/etc/init.toml",
        'version = 1\nshutdown_timeout_ms = 500\n[console]\ncommand = ["/usr/bin/no-such-shell"]\ncwd = "/"\nrespawn = false\n',
      )
      const host = await startMockLifecycleHost(runtimeB, 1)
      try {
        const booted = await runtimeB.boot("/sbin/init")
        await host.registered
        const failed = await host.waitForEvent(
          (ev) => ev.event === "tty-failed" && ev.tty === "/dev/console" && ev.generation === 1,
        )
        expect(failed.error).toBe(`exec(/usr/bin/no-such-shell) failed: errno=${ERRNO.ENOENT}`)
        expect(failed.errno).toBe(ERRNO.ENOENT)
        expect(host.events.some((ev) => ev.event === "tty-started")).toBe(false)
        expect(host.events.some((ev) => ev.event === "tty-exited")).toBe(false)

        await host.sendCommand({ event: "shutdown", mode: "halt", timeout_ms: 500 })
        const outcome = await booted.result
        expect(outcome).toEqual({
          kind: BootOutcomeKind.POWER_ACTION,
          action: PowerAction.Halt,
        })
      } finally {
        await host.close()
      }
    } finally {
      await runtimeB.dispose()
    }

    // Case C: missing configured cwd must fail with chdir error instead of silently running in /.
    const runtimeC = createRuntime({ filesystem: { storage: "memory" } })
    try {
      await installPrograms(runtimeC, [
        loadInitPackage(),
        defineProgramPackage({
          name: "probe",
          programs: [
            {
              path: "/usr/bin/probe",
              prepared: probe.receipt,
              source: async () => probe.bytes,
            },
          ],
        }),
      ])
      await runtimeC.filesystem.mkdirp("/etc")
      await runtimeC.filesystem.writeFile(
        "/etc/init.toml",
        'version = 1\nshutdown_timeout_ms = 500\n[console]\ncommand = ["/usr/bin/probe"]\ncwd = "/no-such-cwd"\nrespawn = false\n',
      )
      const host = await startMockLifecycleHost(runtimeC, 1)
      try {
        const booted = await runtimeC.boot("/sbin/init")
        await host.registered
        const failed = await host.waitForEvent(
          (ev) => ev.event === "tty-failed" && ev.tty === "/dev/console" && ev.generation === 1,
        )
        expect(failed.error).toBe(`chdir(/no-such-cwd) failed: errno=${ERRNO.ENOENT}`)
        expect(failed.errno).toBe(ERRNO.ENOENT)
        expect(host.events.some((ev) => ev.event === "tty-started")).toBe(false)

        await host.sendCommand({ event: "shutdown", mode: "halt", timeout_ms: 500 })
        const outcome = await booted.result
        expect(outcome).toEqual({
          kind: BootOutcomeKind.POWER_ACTION,
          action: PowerAction.Halt,
        })
      } finally {
        await host.close()
      }
    } finally {
      await runtimeC.dispose()
    }
  })

  test("reports the errno of a fork that fails because too many programs run", async () => {
    const probe = await compileProbeGuest()
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: { fs: new URL("./limited-lanes-fs-worker.ts", import.meta.url) },
    })
    try {
      await installPrograms(runtime, [
        loadInitPackage(),
        defineProgramPackage({
          name: "probe",
          programs: [
            {
              path: "/usr/bin/probe",
              prepared: probe.receipt,
              source: async () => probe.bytes,
            },
          ],
        }),
      ])
      await runtime.filesystem.mkdirp("/etc")
      await runtime.filesystem.writeFile(
        "/etc/init.toml",
        'version = 1\nshutdown_timeout_ms = 500\n[console]\ncommand = ["/usr/bin/probe", "full"]\ncwd = "/"\nrespawn = false\n',
      )
      const host = await startMockLifecycleHost(runtime, 1)
      try {
        const booted = await runtime.boot("/sbin/init")
        const consoleOut = startConsoleCollector(booted.console.output)
        await consoleOut.waitFor(`FULL errno=${ERRNO.EAGAIN}`, 60_000)

        const term = booted.openTerminal({ cols: 80, rows: 24 })
        const ready = await term.ready
        await host.sendCommand({
          event: "open-tty",
          tty: ready.slavePath,
          generation: ready.generation,
        })
        const failed = await host.waitForEvent(
          (ev) => ev.event === "tty-failed" && ev.tty === ready.slavePath,
        )
        expect(failed).toEqual({
          event: "tty-failed",
          tty: ready.slavePath,
          generation: ready.generation,
          error: `fork failed: errno=${ERRNO.EAGAIN}`,
          errno: ERRNO.EAGAIN,
        })

        await host.sendCommand({ event: "shutdown", mode: "poweroff", timeout_ms: 500 })
        expect(await booted.result).toEqual({
          kind: BootOutcomeKind.POWER_ACTION,
          action: PowerAction.PowerOff,
        })
        await term.closeAndDrain()
      } finally {
        await host.close()
      }
    } finally {
      await runtime.dispose()
    }
  }, 120_000)

  test("does not respawn an intentionally closed primary console in either close-tty/hangup order", async () => {
    const probe = await compileProbeGuest()
    await runPrimaryCloseNoRespawnCase(probe, true)
    await runPrimaryCloseNoRespawnCase(probe, false)
  })

  test("dispatches a complete shutdown command received immediately before lifecycle EOF", async () => {
    const probe = await compileProbeGuest()
    const runtime = createRuntime({ filesystem: { storage: "memory" } })
    try {
      await installPrograms(runtime, [
        loadInitPackage(),
        defineProgramPackage({
          name: "probe",
          programs: [
            {
              path: "/usr/bin/probe",
              prepared: probe.receipt,
              source: async () => probe.bytes,
            },
          ],
        }),
      ])
      await runtime.filesystem.mkdirp("/etc")
      await runtime.filesystem.mkdirp("/tmp")
      await runtime.filesystem.writeFile(
        "/etc/init.toml",
        'version = 1\nshutdown_timeout_ms = 500\n[console]\ncommand = ["/usr/bin/probe"]\ncwd = "/tmp"\nrespawn = false\n',
      )
      const host = await startMockLifecycleHost(runtime, 1)
      try {
        const booted = await runtime.boot("/sbin/init")
        const consoleOut = startConsoleCollector(booted.console.output)
        await host.registered
        await consoleOut.waitFor("PROBE pid=")
        await host.waitForEvent((ev) => ev.event === "tty-started" && ev.tty === "/dev/console")

        await host.sendCommandAndClose({ event: "shutdown", mode: "halt", timeout_ms: 500 })
        const outcome = await booted.result
        await consoleOut.done
        expect(outcome).toEqual({
          kind: BootOutcomeKind.POWER_ACTION,
          action: PowerAction.Halt,
        })
      } finally {
        await host.close()
      }
    } finally {
      await runtime.dispose()
    }
  })

  test("preserves buffered shutdown line when an earlier open-tty reply fails on a closed lifecycle peer", async () => {
    const probe = await compileProbeGuest()
    await runTwoFrameEofCase(probe, true)
    await runTwoFrameEofCase(probe, false)
  })

  test("boots PID 1, sets ctty with zero leaked FDs, adopts/reaps orphans, and supervises extra open-tty terminals", async () => {
    const probe = await compileProbeGuest()
    const runtime = createRuntime({ filesystem: { storage: "memory" } })
    try {
      await installPrograms(runtime, [
        loadInitPackage(),
        defineProgramPackage({
          name: "probe",
          programs: [
            {
              path: "/usr/bin/probe",
              prepared: probe.receipt,
              source: async () => probe.bytes,
            },
          ],
        }),
      ])
      await runtime.filesystem.mkdirp("/etc")
      await runtime.filesystem.mkdirp("/tmp")
      await runtime.filesystem.writeFile("/etc/motd", "Hello Waffle MOTD\n")
      await runtime.filesystem.writeFile(
        "/etc/init.toml",
        [
          "version = 1",
          "shutdown_timeout_ms = 1000",
          "",
          "[console]",
          'command = ["/usr/bin/probe"]',
          'cwd = "/tmp"',
          "respawn = false",
          'motd = "/etc/motd"',
          "",
          "[env]",
          'INIT_TEST_VAR = "from-toml"',
          'PATH = "/usr/bin:/bin:/sbin"',
          "",
        ].join("\n"),
      )

      const host = await startMockLifecycleHost(runtime, 1)
      try {
        const booted = await runtime.boot("/sbin/init")
        const consoleOut = startConsoleCollector(booted.console.output)
        await host.registered
        expect(host.peer().generation).toBe(booted.initImageGeneration)

        await consoleOut.waitFor("waffle init: kernel ")
        await consoleOut.waitFor("Hello Waffle MOTD")
        await consoleOut.waitFor("PROBE pid=")
        const bannerText = consoleOut.text()
        expect(bannerText).toContain("ppid=1")
        expect(bannerText).toContain("leaked=0")
        expect(bannerText).toContain("env=from-toml")

        await consoleOut.waitFor("ORPHAN_DONE")
        // Verify orphan grandchild was reparented to PID 1 and reaped cleanly with zero zombies.
        const orphanText = await runtime.filesystem.readText("/tmp/orphan.txt")
        expect(orphanText).toMatch(/^orphan_pid=\d+ orphan_ppid=1\n$/)
        const orphanPid = /^orphan_pid=(\d+)/.exec(orphanText ?? "")?.[1]
        expect(orphanPid).toBeDefined()
        await waitForOrphanReaped(runtime, orphanPid!)

        // Wait for primary tty-started lifecycle event.
        const primaryStarted = await host.waitForEvent(
          (ev) => ev.event === "tty-started" && ev.tty === "/dev/console",
        )
        expect(primaryStarted.pid).toBeGreaterThan(1)

        // Open an extra terminal via boot.openTerminal() + open-tty lifecycle event.
        // Update init.toml to verify open-tty spawns configured shell, or keep /usr/bin/probe
        // (probe reads stdin and echoes PONG / exits on "exit").
        const extraTerm = booted.openTerminal({ cols: 80, rows: 24 })
        const extraReady = await extraTerm.ready
        const extraOut = startConsoleCollector(extraTerm.output)
        await host.sendCommand({
          event: "open-tty",
          tty: extraReady.slavePath,
          generation: extraReady.generation,
        })
        const extraStarted = await host.waitForEvent(
          (ev) =>
            ev.event === "tty-started" &&
            ev.tty === extraReady.slavePath &&
            ev.generation === extraReady.generation,
        )
        expect(extraStarted.pid).toBeGreaterThan(1)
        await extraOut.waitFor("PROBE pid=")
        expect(extraOut.text()).toContain("leaked=0")

        // Exit extra terminal without taking down primary console.
        await writeTerminal(extraTerm, "exit\n")
        const extraExited = await host.waitForEvent(
          (ev) =>
            ev.event === "tty-exited" &&
            ev.tty === extraReady.slavePath &&
            ev.generation === extraReady.generation,
        )
        expect(extraExited.pid).toBe(extraStarted.pid)
        await extraTerm.closeAndDrain()

        // Primary console must still be alive and responsive!
        await writeTerminal(booted.console, "ping\n")
        await consoleOut.waitFor("PONG pid=")

        // Shut down cleanly via host lifecycle shutdown event.
        await host.sendCommand({ event: "shutdown", mode: "poweroff", timeout_ms: 500 })
        const outcome = await booted.result
        await consoleOut.done
        expect(outcome).toEqual({
          kind: BootOutcomeKind.POWER_ACTION,
          action: PowerAction.PowerOff,
        })
      } finally {
        await host.close()
      }
    } finally {
      await runtime.dispose()
    }
  })

  test("executes SIGTERM -> SIGKILL escalation, sync(), and exact reboot/poweroff/halt BootOutcomes", async () => {
    const probe = await compileProbeGuest()
    const cases = [
      { binary: "/sbin/reboot", action: PowerAction.Reboot },
      { binary: "/sbin/poweroff", action: PowerAction.PowerOff },
      { binary: "/sbin/halt", action: PowerAction.Halt },
    ] as const

    for (const item of cases) {
      const runtime = createRuntime({ filesystem: { storage: "memory" } })
      try {
        await installPrograms(runtime, [
          loadInitPackage(),
          defineProgramPackage({
            name: "probe",
            programs: [
              {
                path: "/usr/bin/probe",
                prepared: probe.receipt,
                source: async () => probe.bytes,
              },
            ],
          }),
        ])
        await runtime.filesystem.mkdirp("/etc")
        await runtime.filesystem.mkdirp("/tmp")
        await runtime.filesystem.writeFile(
          "/etc/init.toml",
          [
            "version = 1",
            "shutdown_timeout_ms = 200",
            "",
            "[console]",
            `command = ["/usr/bin/probe", "stubborn", "${item.binary}"]`,
            'cwd = "/"',
            "respawn = false",
            "",
          ].join("\n"),
        )
        const booted = await runtime.boot("/sbin/init")
        const consoleOut = startConsoleCollector(booted.console.output)
        const outcome = await booted.result
        await consoleOut.done
        expect(outcome).toEqual({
          kind: BootOutcomeKind.POWER_ACTION,
          action: item.action,
        })
        expect(consoleOut.text()).toContain("init: stopping processes...")
        // Stubborn child received SIGTERM first, ignored it, and PID 1 escalated to SIGKILL -> reboot.
        const sawTerm = await runtime.filesystem.readText("/tmp/stubborn.sigterm")
        expect(sawTerm).toBe("term\n")
      } finally {
        await runtime.dispose()
      }
    }
  })
})
