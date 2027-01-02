import { expect, test } from "bun:test"
import { codexAccount, codexCommands, codexEnvironment, codexPrograms } from "../index.ts"

test("both programs use the shell's directory and the caller's home", () => {
  const options = { bin: "/opt/bin/", home: "/homes/a", env: { PATH: "/special:/opt/bin" } }
  const commands = codexCommands(options)
  const env = codexEnvironment(options)
  const programs = codexPrograms({
    bin: options.bin,
    codex: { wasm: new URL("file:///cli") },
    helper: { wasm: new URL("file:///helper") },
  })
  expect(programs.map((p) => p.path)).toEqual(["/opt/bin/codex", "/opt/bin/codex-code-mode-host"])
  expect(env).toMatchObject({
    PATH: "/opt/bin:/special",
    HOME: options.home,
    TOKIO_WORKER_THREADS: "2",
    SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
  })
  for (const command of [commands.start("model"), commands.resume(), commands.logout()]) {
    expect(command.path).toBe(programs[0].path)
    expect(command.env).toEqual(env)
  }
})

test("cleanup is confined to one account and checks the final sync", async () => {
  const files = new Set([
    "/a/.codex/.auth-1",
    "/a/.codex/auth.json",
    "/a/.codex/.auth-x/nested",
    "/b/.codex/auth.json",
    "/a/.codex/config.toml",
  ])
  const fs = {
    mkdirp: async () => {},
    listFiles: async (dir: string) => Array.from(files).filter((f) => f.startsWith(dir + "/")),
    remove: async (f: string) => {
      return files.delete(f)
    },
    sync: async () => [],
  }
  const account = codexAccount(fs, "/a")
  await account.prepare()
  expect(await account.hasLogin()).toBe(true)
  expect(files.has("/a/.codex/.auth-1")).toBe(false)
  fs.sync = async () => {
    throw new Error("private")
  }
  const result = await account.signOut(async () => {
    throw new Error("private")
  })
  expect(result).toEqual({ signedOut: false, loginRemoved: false, logsRemoved: false })
  expect(Array.from(files)).toEqual([
    "/a/.codex/.auth-x/nested",
    "/b/.codex/auth.json",
    "/a/.codex/config.toml",
  ])
})
