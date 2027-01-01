import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/**
 * A stand-in for mise with its observable contract: `mise which <tool>` prints the selected
 * binary (here `$MISE_FAKE_TOOLS/<tool>`), and a shim (a link to mise named after the tool)
 * exports the `[env]` assignments of `MISE_GLOBAL_CONFIG_FILE` before running that binary.
 */
const fakeMise = (executable: string) => `#!/bin/sh
tool=$(basename "$0")
if [ "$tool" = "${executable}" ]; then
  if [ "$1" = which ]; then echo "$MISE_FAKE_TOOLS/$2"; else echo "mise 0.0.0-fixture"; fi
  exit 0
fi
if [ -n "$MISE_GLOBAL_CONFIG_FILE" ]; then set -a; . "$MISE_GLOBAL_CONFIG_FILE"; set +a; fi
exec "$MISE_FAKE_TOOLS/$tool" "$@"
`
const EXECUTABLE_MODE = 0o755

/** Writes the fake mise under `root` and returns the directory of shims for `tools`. */
export function writeFakeMise(root: string, tools: readonly string[], executable = "mise"): string {
  const bin = join(root, "bin")
  const shims = join(root, "shims")
  mkdirSync(bin, { recursive: true })
  mkdirSync(shims, { recursive: true })
  const mise = join(bin, executable)
  writeFileSync(mise, fakeMise(executable))
  chmodSync(mise, EXECUTABLE_MODE)
  for (const tool of tools) symlinkSync(mise, join(shims, tool))
  return shims
}

/** Writes an executable script `name` under `directory` that prints `version`. */
export function writeFakeTool(directory: string, name: string, version: string): string {
  mkdirSync(directory, { recursive: true })
  const path = join(directory, name)
  writeFileSync(path, `#!/bin/sh\necho "${version}"\n`)
  chmodSync(path, EXECUTABLE_MODE)
  return path
}
