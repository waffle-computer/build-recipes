import { expect, test } from "bun:test"
import { codexSettings, installSettings } from "../index.ts"

test("the same settings work with a file list and the runtime writer", async () => {
  const files: { path: string; content: string | Uint8Array }[] = []
  const settings = {
    config: 'sandbox_mode = "danger-full-access"',
    certificates: new Uint8Array([1]),
    harmlessRules: "rule",
  }
  await installSettings(
    {
      mkdirp: async () => {},
      writeFile: async (path, content) => {
        files.push({ path, content })
      },
    },
    settings,
  )
  expect(files[0].content).toContain("features.daemon_auto_start = false")
  expect(files).toEqual(codexSettings(settings))
  expect(files.map((file) => file.path)).toEqual([
    "/etc/codex/config.toml",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/codex/rules/harmless.rules",
  ])
  expect(codexSettings({ config: settings.config })).toHaveLength(1)
})
