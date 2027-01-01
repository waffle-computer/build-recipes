import { BootOutcomeKind, PowerAction, type Runtime } from "@waffle-os/runtime";
import { installPrograms, type ProgramPackage } from "@waffle-os/runtime/programs";
import type { FamilyAcceptanceCase, FamilyAcceptanceSession } from "../acceptance/session.ts";
import { FAMILY } from "../release-schema.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

const EXIT_KIND = {
  EXITED: "exited",
} as const;

const LOCAL_OP = {
  ACCEPTED: "accepted",
  REPLY: "reply",
  RECEIVE: "receive",
  SEND: "send",
  CLOSE: "close",
} as const;

const HOST_SOCK_DIR = "/run";
const HOST_SOCK_NAME = "waffle-host.sock";
const HOST_RECV_LEN = 4096;
const CMD_DEADLINE_MS = 30_000;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

interface HostControlRequest {
  readonly cmd: string;
  readonly argv: readonly string[];
  readonly cwd: string;
}

type LocalPortEvent =
  | {
      readonly op: typeof LOCAL_OP.ACCEPTED;
      readonly client: number;
      readonly credentials: { readonly pid: number; readonly uid: number; readonly gid: number };
    }
  | {
      readonly op: typeof LOCAL_OP.REPLY;
      readonly id: number;
      readonly errno: number;
      readonly data?: Uint8Array;
    };

interface MockHostServer {
  readonly requests: readonly HostControlRequest[];
  readonly close: () => Promise<void>;
}

async function startMockHostControlServer(runtime: Runtime): Promise<MockHostServer> {
  await runtime.filesystem.mkdirp(HOST_SOCK_DIR);
  const dir = await runtime.filesystem.directoryHandle(HOST_SOCK_DIR);
  const network = await runtime.network();
  let listener: Awaited<ReturnType<typeof network.listenLocal>>;
  try {
    listener = await network.listenLocal({
      directory: dir.handle,
      name: HOST_SOCK_NAME,
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    });
  } finally {
    dir.release();
  }

  const requests: HostControlRequest[] = [];
  let nextId = 1;
  const pending = new Map<number, (ev: Extract<LocalPortEvent, { op: "reply" }>) => void>();

  const callPort = (message: Record<string, unknown>) =>
    new Promise<Extract<LocalPortEvent, { op: "reply" }>>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      listener.port.postMessage({ id, ...message });
    });

  const sendLine = async (client: number, payload: Record<string, unknown>) => {
    const data = ENCODER.encode(`${JSON.stringify(payload)}\n`);
    await callPort({ op: LOCAL_OP.SEND, client, data });
  };

  const handleClient = async (client: number) => {
    let buffered = "";
    for (;;) {
      const reply = await callPort({
        op: LOCAL_OP.RECEIVE,
        client,
        length: HOST_RECV_LEN,
        capacity: 0,
      });
      if (reply.errno !== 0 || !reply.data || reply.data.byteLength === 0) break;
      buffered += DECODER.decode(reply.data, { stream: true });
      const newline = buffered.indexOf("\n");
      if (newline === -1) continue;
      const parsed = JSON.parse(buffered.slice(0, newline)) as HostControlRequest;
      requests.push(parsed);
      await respondToHostRequest(client, parsed, sendLine);
      break;
    }
    await callPort({ op: LOCAL_OP.CLOSE, client });
  };

  listener.port.onmessage = ({ data }: MessageEvent<LocalPortEvent>) => {
    if (data.op === LOCAL_OP.REPLY) {
      const resolve = pending.get(data.id);
      pending.delete(data.id);
      resolve?.(data);
      return;
    }
    if (data.op === LOCAL_OP.ACCEPTED) {
      void handleClient(data.client);
    }
  };

  return {
    requests,
    async close() {
      await listener.close();
      listener.port.close();
    },
  };
}

async function respondToHostRequest(
  client: number,
  req: HostControlRequest,
  sendLine: (client: number, payload: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  if (req.cmd === "status") {
    await sendLine(client, { type: "stdout", data: `OPFS: ready cwd=${req.cwd}\n` });
    await sendLine(client, { type: "exit", code: 0 });
    return;
  }
  if (req.cmd === "pkg") {
    await sendLine(client, { type: "stdout", data: `pkg:${req.argv.join(" ")}\n` });
    await sendLine(client, { type: "stderr", data: "pkg-note\n" });
    await sendLine(client, { type: "exit", code: 0 });
    return;
  }
  if (req.cmd === "save") {
    await sendLine(client, { type: "stdout", data: "saved\n" });
    await sendLine(client, { type: "exit", code: 0 });
    return;
  }
  if (req.cmd === "reset") {
    await sendLine(client, { type: "error", message: "confirmation declined", code: 1 });
    return;
  }
  await sendLine(client, { type: "error", message: `unknown ${req.cmd}`, code: 2 });
}

async function collectStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  let text = "";
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    text += DECODER.decode(next.value, { stream: true });
  }
  text += DECODER.decode();
  return text;
}

async function bootInitOnce(
  createIsolatedRuntime: () => Runtime,
  initPkg: ProgramPackage,
  powerBinary: string,
  expectedAction: (typeof PowerAction)[keyof typeof PowerAction],
): Promise<void> {
  const bootRuntime = createIsolatedRuntime();
  try {
    await installPrograms(bootRuntime, [initPkg]);
    await bootRuntime.filesystem.mkdirp("/etc");
    await bootRuntime.filesystem.writeFile("/etc/motd", "Waffle MOTD\n");
    await bootRuntime.filesystem.writeFile(
      "/etc/init.toml",
      [
        "version = 1",
        "shutdown_timeout_ms = 1000",
        "",
        "[console]",
        `command = ["${powerBinary}"]`,
        'cwd = "/"',
        "respawn = false",
        'motd = "/etc/motd"',
        "",
        "[env]",
        'PATH = "/usr/bin:/bin:/sbin"',
        "",
      ].join("\n"),
    );
    const booted = await bootRuntime.boot("/sbin/init");
    const outputPromise = collectStreamText(booted.console.output);
    const outcome = await booted.result;
    const output = await outputPromise;
    assert(
      outcome.kind === BootOutcomeKind.POWER_ACTION && outcome.action === expectedAction,
      `Expected ${expectedAction} boot outcome, got ${JSON.stringify(outcome)}`,
    );
    assert(
      output.includes("waffle init: kernel "),
      `Missing real kernel boot line on console: ${JSON.stringify(output)}`,
    );
    assert(
      output.includes("Waffle MOTD"),
      `Missing /etc/motd on console: ${JSON.stringify(output)}`,
    );
    assert(
      output.includes("init: stopping processes..."),
      `Missing shutdown announcement on console: ${JSON.stringify(output)}`,
    );
  } finally {
    await bootRuntime.dispose();
  }
}

async function runInitAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/etc");
  await session.filesystem.writeFile(
    "/etc/init.toml",
    'version = 1\nshutdown_timeout_ms = 1500\n[console]\ncommand = ["/bin/sh"]\n',
  );

  const syncRun = await session.runtime.run("/usr/bin/sync", [], {
    cwd: "/",
    deadlineMs: CMD_DEADLINE_MS,
  });
  assert(
    syncRun.exit?.kind === EXIT_KIND.EXITED && syncRun.exit.code === 0,
    `sync failed: ${JSON.stringify(syncRun.exit)}`,
  );

  const checkRun = await session.runtime.run("/sbin/init", ["--check-config", "/etc/init.toml"], {
    cwd: "/",
    deadlineMs: CMD_DEADLINE_MS,
  });
  assert(
    checkRun.exit?.kind === EXIT_KIND.EXITED && checkRun.exit.code === 0,
    `init --check-config failed: ${JSON.stringify(checkRun.exit)} stderr=${DECODER.decode(checkRun.stderr.bytes)}`,
  );

  const nonPid1 = await session.runtime.run("/sbin/init", [], {
    cwd: "/",
    deadlineMs: CMD_DEADLINE_MS,
  });
  assert(
    nonPid1.exit?.kind === EXIT_KIND.EXITED &&
      nonPid1.exit.code === 1 &&
      DECODER.decode(nonPid1.stderr.bytes).includes("must be run as PID 1"),
    `Non-PID-1 init did not refuse cleanly: exit=${JSON.stringify(nonPid1.exit)} stderr=${DECODER.decode(nonPid1.stderr.bytes)}`,
  );

  const initPkg = session.packages?.find((pkg) => pkg.name === FAMILY.INIT);
  if (!session.scheduleAfterRuntimeDispose || !initPkg) return;

  session.scheduleAfterRuntimeDispose(async (createRuntime) => {
    await bootInitOnce(createRuntime, initPkg, "/sbin/poweroff", PowerAction.PowerOff);
    await bootInitOnce(createRuntime, initPkg, "/sbin/reboot", PowerAction.Reboot);
  });
}

async function runHostctlAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-hostctl");

  const absent = await session.runtime.run("/usr/bin/status", [], {
    cwd: "/accept-hostctl",
    deadlineMs: CMD_DEADLINE_MS,
  });
  assert(
    absent.exit?.kind === EXIT_KIND.EXITED &&
      absent.exit.code === 1 &&
      DECODER.decode(absent.stderr.bytes).includes("host control socket unavailable"),
    `Expected missing host socket error, got exit=${JSON.stringify(absent.exit)} stderr=${DECODER.decode(absent.stderr.bytes)}`,
  );

  const server = await startMockHostControlServer(session.runtime);
  try {
    const statusRun = await session.runtime.run("/usr/bin/status", [], {
      cwd: "/accept-hostctl",
      deadlineMs: CMD_DEADLINE_MS,
    });
    assert(
      statusRun.exit?.kind === EXIT_KIND.EXITED &&
        statusRun.exit.code === 0 &&
        DECODER.decode(statusRun.stdout.bytes) === "OPFS: ready cwd=/accept-hostctl\n" &&
        DECODER.decode(statusRun.stderr.bytes) === "",
      `status failed: exit=${JSON.stringify(statusRun.exit)} out=${JSON.stringify(DECODER.decode(statusRun.stdout.bytes))}`,
    );

    const pkgRun = await session.runtime.run("/usr/bin/pkg", ["list"], {
      cwd: "/accept-hostctl",
      deadlineMs: CMD_DEADLINE_MS,
    });
    assert(
      pkgRun.exit?.kind === EXIT_KIND.EXITED &&
        pkgRun.exit.code === 0 &&
        DECODER.decode(pkgRun.stdout.bytes) === "pkg:list\n" &&
        DECODER.decode(pkgRun.stderr.bytes) === "pkg-note\n",
      `pkg list failed: exit=${JSON.stringify(pkgRun.exit)}`,
    );

    const saveRun = await session.runtime.run("/usr/bin/save", [], {
      cwd: "/accept-hostctl",
      deadlineMs: CMD_DEADLINE_MS,
    });
    assert(
      saveRun.exit?.kind === EXIT_KIND.EXITED &&
        saveRun.exit.code === 0 &&
        DECODER.decode(saveRun.stdout.bytes) === "saved\n",
      `save failed: exit=${JSON.stringify(saveRun.exit)}`,
    );

    const resetRun = await session.runtime.run("/usr/bin/reset", [], {
      cwd: "/accept-hostctl",
      stdin: ENCODER.encode("y\n"),
      deadlineMs: CMD_DEADLINE_MS,
    });
    assert(
      resetRun.exit?.kind === EXIT_KIND.EXITED &&
        resetRun.exit.code === 1 &&
        DECODER.decode(resetRun.stderr.bytes).includes("confirmation declined"),
      `reset declined flow failed: exit=${JSON.stringify(resetRun.exit)} stderr=${DECODER.decode(resetRun.stderr.bytes)}`,
    );

    assert(server.requests.length === 4, `Expected 4 host requests, got ${server.requests.length}`);
  } finally {
    await server.close();
  }
}

export const initHostctlAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  {
    name: "hostctl multi-call pkg, status, save, reset over /run/waffle-host.sock and missing-socket error",
    family: FAMILY.HOSTCTL,
    run: runHostctlAcceptance,
  },
  {
    name: "init PID 1 boot, /etc/init.toml, motd, continuation fork, sync, and ordered poweroff/reboot",
    family: FAMILY.INIT,
    run: runInitAcceptance,
  },
];
