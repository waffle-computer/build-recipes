import { withCargoHome } from "../../../tools/offline/build-paths.ts"

/** What the build machine may tell the build: where its tools are, how many jobs to run and how to reach the network. */
const ALLOWED: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "RUSTUP_HOME",
  "CARGO_HOME",
  "WASI_SDK_PATH",
  "WAFFLE_DEV_SYSROOT",
  "WAFFLE_WASI_LIBC_ARCHIVE",
  "CARGO_BUILD_JOBS",
  "CARGO_TERM_COLOR",
  "CARGO_NET_OFFLINE",
  "CARGO_NET_RETRY",
  "MALLOC_CONF",
  "HTTPS_PROXY",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
])

/**
 * The environment of every build step. Codex compiles some variables into the program if they are set: a commit, and a
 * key for a service that switches features on. So only these ones get through, and the commit is the pinned one.
 */
export function buildEnvironment(commit: string, host: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const known = Object.entries(host).filter(([name]) => ALLOWED.has(name))
  return {
    ...withCargoHome(Object.fromEntries(known)),
    LANG: "C",
    CODEX_BUILD_COMMIT: commit,
    STABLE_GIT_COMMIT: commit,
  }
}
