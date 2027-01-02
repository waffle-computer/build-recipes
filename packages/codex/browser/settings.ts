import type { RuntimeFilesystem } from "@waffle-os/runtime"
export const CERTIFICATES = "/etc/ssl/certs/ca-certificates.crt"
export const LOGS = "/var/log/codex"

export interface CodexSettings {
  config: string
  certificates?: string | Uint8Array
  harmlessRules?: string
}

export function codexSettings({ config, certificates, harmlessRules }: CodexSettings) {
  const files: { path: string; content: string | Uint8Array }[] = [
    { path: "/etc/codex/config.toml", content: config },
  ]
  if (certificates !== undefined) files.push({ path: CERTIFICATES, content: certificates })
  const rules = "/etc/codex/rules/harmless.rules"
  if (harmlessRules !== undefined) files.push({ path: rules, content: harmlessRules })
  const directories = ["/tmp"].concat(files.map(({ path }) => path.slice(0, path.lastIndexOf("/"))))
  const absent = harmlessRules === undefined ? [rules] : []
  return { directories, files, absent }
}

/** Install once per runtime. Personal settings and saved logins stay in the caller's home. */
export async function installSettings(
  fs: Pick<RuntimeFilesystem, "mkdirp" | "writeFile" | "remove">,
  settings: CodexSettings,
) {
  const { directories, files, absent } = codexSettings(settings)
  for (const path of directories) await fs.mkdirp(path)
  for (const path of absent) await fs.remove(path)
  for (const { path, content } of files) await fs.writeFile(path, content)
}
