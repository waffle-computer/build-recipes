import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { codexSettings, installSettings } from "../index.ts"

test("the recipe config sets the daemon and log location, and caller TOML is unchanged", () => {
  const config = readFileSync(new URL("../../config/config.toml", import.meta.url), "utf8")
  expect(Bun.TOML.parse(config)).toMatchObject({
    log_dir: "/var/log/codex",
    features: { daemon_auto_start: false },
  })
  const custom = 'log_dir = "/logs"\n[features]\ndaemon_auto_start = false\n'
  expect(codexSettings({ config: custom }).files).toEqual([
    { path: "/etc/codex/config.toml", content: custom },
  ])
})
test("the writer follows the plan and removes approval rules on opt-out", async () => {
  const files = new Map<string, string | Uint8Array>()
  const folders = new Set<string>()
  const fs = {
    mkdirp: async (path: string) => {
      folders.add(path)
    },
    writeFile: async (path: string, content: string | Uint8Array) => {
      files.set(path, content)
    },
    remove: async (path: string) => files.delete(path),
  }
  const settings = {
    config: 'sandbox_mode = "danger-full-access"',
    certificates: new Uint8Array([1]),
    harmlessRules: "rule",
  }
  await installSettings(fs, settings)
  const plan = codexSettings(settings)
  expect(Array.from(files, ([path, content]) => ({ path, content }))).toEqual(plan.files)
  expect(plan.absent).toEqual([])
  expect(plan.directories).toEqual(Array.from(folders))
  expect(folders.has("/tmp")).toBe(true)
  const rules = "/etc/codex/rules/harmless.rules"
  expect(files.has(rules)).toBe(true)
  const guarded = { config: settings.config }
  expect(codexSettings(guarded).absent).toEqual([rules])
  await installSettings(fs, guarded)
  expect(files.has(rules)).toBe(false)
  expect(files.has("/etc/ssl/certs/ca-certificates.crt")).toBe(true)
})
