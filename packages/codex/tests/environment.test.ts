import assert from "node:assert/strict"
import { test } from "node:test"
import { buildEnvironment } from "../scripts/environment.ts"

test("what the host sets beside its tools doesn't reach the program", () => {
  const host = {
    PATH: "/usr/bin",
    HOME: "/home/build",
    CARGO_HOME: "/home/build/.cargo",
    WAFFLE_DEV_SYSROOT: "/local/sysroots",
    WAFFLE_WASI_LIBC_ARCHIVE: "/archives/wasi-libc.tar.gz",
  }
  const extra = {
    GIT_COMMIT: "of-another-repository",
    CODEX_BUILD_COMMIT: "of-another-build",
    CODEX_BUNDLED_STATSIG_CLIENT_KEY: "a-key",
    RUSTFLAGS: "-Copt-level=0",
  }
  const environment = buildEnvironment("pinned", { ...host, ...extra })
  assert.deepEqual(environment, buildEnvironment("pinned", host))
  assert.equal(environment.CODEX_BUILD_COMMIT, "pinned")
  for (const [name, value] of Object.entries(host)) assert.equal(environment[name], value)
})
