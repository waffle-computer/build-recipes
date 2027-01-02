import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { execFileSync } from "node:child_process"

const root = join(import.meta.dirname, "..")
const destination = resolve(process.argv[2] ?? join(root, ".build"))
mkdirSync(destination, { recursive: true })
const stage = mkdtempSync(join(destination, "codex-package-"))
try {
  cpSync(join(root, "browser"), stage, {
    recursive: true,
    filter: (path) => !path.endsWith("/tests") && !path.endsWith("/node_modules"),
  })
  cpSync(join(root, "config"), join(stage, "config"), { recursive: true })
  copyFileSync(join(root, "../../LICENSE"), join(stage, "LICENSE"))
  execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--destination", destination], {
    cwd: stage,
    stdio: "inherit",
  })
} finally {
  rmSync(stage, { recursive: true, force: true })
}
