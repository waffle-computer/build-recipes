import type { RuntimeFilesystem } from "@waffle-os/runtime"

export const CERTIFICATES = "/etc/ssl/certs/ca-certificates.crt"
export const LOGS = "/var/log/codex"

export interface CodexSettings {
  config: string
  certificates?: string | Uint8Array
  harmlessRules?: string
}

/** Install once per runtime. Personal settings and saved logins stay in the caller's home. */
export async function installSettings(fs: RuntimeFilesystem, settings: CodexSettings) {
  await fs.mkdirp("/tmp")
  await fs.mkdirp("/etc/codex/rules")
  await fs.writeFile("/etc/codex/config.toml", `log_dir = "${LOGS}"\n${settings.config}`)
  if (settings.certificates !== undefined) {
    await fs.mkdirp("/etc/ssl/certs")
    await fs.writeFile(CERTIFICATES, settings.certificates)
  }
  const path = "/etc/codex/rules/harmless.rules"
  if (settings.harmlessRules !== undefined) await fs.writeFile(path, settings.harmlessRules)
  else if (await fs.lookup(path)) await fs.remove(path)
}
