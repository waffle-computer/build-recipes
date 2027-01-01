import type { CommandResult } from "@waffle-os/runtime";

/** Where a session installs the program that gives a command its descriptors, umask and `argv[0]`. */
export const LAUNCHER_PATH = "/usr/libexec/acceptance-launcher";

export type ProcessExit = NonNullable<CommandResult["exit"]>;

export const Signal = { SIGINT: 2, SIGKILL: 9, SIGPIPE: 13, SIGTERM: 15 } as const;

/** The first word of a step of `launcher.c`. */
export const RedirectKind = {
  CLOSE: "close",
  /** A file or folder, open for reading. */
  READ: "read",
  /** A pipe with the bytes of a file, and nobody who writes any more. */
  PIPE: "pipe",
  /** A pipe that nobody reads. */
  BROKEN_PIPE: "broken-pipe",
  /** A pipe that stays open unread, so writes to it wait once it is full. */
  UNREAD_PIPE: "unread-pipe",
  /** Not a new descriptor: another process writes `PIPE_IS_FULL` to stderr once the descriptor's pipe is full. */
  REPORT_FULL: "report-full",
} as const;

export const PIPE_IS_FULL = "pipe is full\n";

export type Redirect =
  | { readonly kind: typeof RedirectKind.CLOSE; readonly fd: number }
  | {
      readonly kind: typeof RedirectKind.READ;
      readonly fd: number;
      readonly path: string;
      readonly offset?: number;
    }
  | { readonly kind: typeof RedirectKind.PIPE; readonly fd: number; readonly path: string }
  | {
      readonly kind:
        | typeof RedirectKind.BROKEN_PIPE
        | typeof RedirectKind.UNREAD_PIPE
        | typeof RedirectKind.REPORT_FULL;
      readonly fd: number;
    };

export interface LaunchRequest {
  readonly executable: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Nothing means an input that is over at once. */
  readonly stdin?: string | Uint8Array | ReadableStream<Uint8Array>;
  /** Done in this order, before the program starts. */
  readonly redirects?: readonly Redirect[];
  readonly umask?: number;
  /** Programs of `/usr/bin` that run first, one after the other, on the same descriptors. Each has to succeed. */
  readonly before?: readonly (readonly string[])[];
}

export const closed = (...fds: readonly number[]): Redirect[] =>
  fds.map((fd) => ({ kind: RedirectKind.CLOSE, fd }));

function redirectStep(redirect: Redirect): string {
  switch (redirect.kind) {
    case RedirectKind.CLOSE:
    case RedirectKind.BROKEN_PIPE:
    case RedirectKind.UNREAD_PIPE:
    case RedirectKind.REPORT_FULL:
      return `${redirect.kind}:${redirect.fd}`;
    case RedirectKind.READ:
      return `${redirect.kind}:${redirect.fd}:${redirect.offset ?? 0}:${redirect.path}`;
    case RedirectKind.PIPE:
      return `${redirect.kind}:${redirect.fd}:${redirect.path}`;
  }
}

const runStep = (argv: readonly string[]): string[] =>
  [`run:${argv.length + 1}`, `/usr/bin/${argv[0]}`].concat(argv);

/** The arguments of the launcher for a request. */
export function launcherArguments(request: LaunchRequest): string[] {
  const { executable, argv, redirects = [], before = [], umask } = request;
  const steps = umask === undefined ? [] : [`umask:${umask.toString(8)}`];
  return steps.concat(redirects.map(redirectStep), before.flatMap(runStep), "--", executable, argv);
}
