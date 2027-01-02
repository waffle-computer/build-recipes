import type { RuntimeFilesystem } from "@waffle-os/runtime"
export const CERTIFICATES = "/etc/ssl/certs/ca-certificates.crt"
export const LOGS = "/var/log/codex"

export interface CodexSettings {
  config: string
  certificates?: string | Uint8Array
  harmlessRules?: string
}

export function codexSettings({ config, certificates, harmlessRules }: CodexSettings) {
  // Bash starts Codex without flags. Use the embedded server for that launch too.
  const files: { path: string; content: string | Uint8Array }[] = [
    {
      path: "/etc/codex/config.toml",
      content: `log_dir = "${LOGS}"\nfeatures.daemon_auto_start = false\n${config}`,
    },
  ]
  if (certificates !== undefined) files.push({ path: CERTIFICATES, content: certificates })
  if (harmlessRules !== undefined)
    files.push({ path: "/etc/codex/rules/harmless.rules", content: harmlessRules })
  return files
}

/** Install once per runtime. Personal settings and saved logins stay in the caller's home. */
export async function installSettings(
  fs: Pick<RuntimeFilesystem, "mkdirp" | "writeFile">,
  settings: CodexSettings,
) {
  await fs.mkdirp("/tmp")
  for (const { path, content } of codexSettings(settings)) {
    await fs.mkdirp(path.slice(0, path.lastIndexOf("/")))
    await fs.writeFile(path, content)
  }
}
