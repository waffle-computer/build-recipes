import { CODEX_PATHS } from "./program.ts"
import { CERTIFICATES } from "./settings.ts"

export interface CodexOptions {
  home: string
  env?: Readonly<Record<string, string>>
}

const LOGOUT_MS = 30_000
/** Give a shell the same paths and worker limit as a direct launch. */
export function codexEnvironment({ home, env }: CodexOptions) {
  return {
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    LANG: "C.UTF-8",
    SHELL: "/bin/bash",
    ...env,
    HOME: home,
    PATH: env?.PATH ?? "/usr/bin:/bin",
    // Each worker thread needs about 8 MiB on Safari.
    TOKIO_WORKER_THREADS: "2",
    SSL_CERT_FILE: env?.SSL_CERT_FILE ?? CERTIFICATES,
  }
}

export function codexCommands(options: CodexOptions) {
  const { codex: path } = CODEX_PATHS
  const env = codexEnvironment(options)
  return {
    start: (model?: string) => ({
      path,
      args: model ? ["--no-daemon", "-m", model] : ["--no-daemon"],
      env,
    }),
    resume: () => ({ path, args: ["--no-daemon", "resume", "--last"], env }),
    logout: () => ({ path, args: ["logout"], env, deadlineMs: LOGOUT_MS }),
  }
}
