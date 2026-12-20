import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { BLENDER_INSTALL } from "./install.ts"
import { packageRoot, repoRoot, workRoot } from "./lock.ts"

const RECEIPTS = "preparedReceipts: this.platform.image.units.map((unit) => unit.receipt)"
const SPEC = "blender.spec.ts"

/** The desktop admits prepared binaries at boot, before the test opens the shell. */
function stageDesktop(source: string, root: string) {
  const archive = join(root, "desktop.tar")
  execFileSync("git", ["-C", source, "archive", "--output", archive, "HEAD"])
  execFileSync("tar", ["-xf", archive, "-C", root])
  const session = join(root, "src/session/session.ts")
  const code = readFileSync(session, "utf8")
  assert.ok(code.includes(RECEIPTS), "Desktop no longer registers program receipts here")
  const receipt = readFileSync(join(BLENDER_INSTALL.root, BLENDER_INSTALL.receipt), "utf8")
  writeFileSync(session, code.replace(RECEIPTS, RECEIPTS + ".concat(" + receipt + ")"))
  copyFileSync(join(packageRoot, "desktop", SPEC + ".in"), join(root, "tests/e2e", SPEC))
}

function stageProgram(root: string) {
  const files = join(root, "dist/blender")
  mkdirSync(files, { recursive: true })
  const { root: install, program } = BLENDER_INSTALL
  copyFileSync(join(install, program), join(files, program))
  execFileSync("tar", ["-C", install, "--exclude=usr/bin", "-cf", join(files, "root.tar"), "usr"])
}

function main() {
  const source = process.env.WAFFLE_OS
  assert.ok(source, "Set WAFFLE_OS to a Waffle OS checkout")
  const { runtime } = JSON.parse(readFileSync(resolve(repoRoot, "waffle-sdk.lock.json"), "utf8"))
  const root = mkdtempSync(join(workRoot, "desktop-test-"))
  const run = (args: string[]) =>
    execFileSync("bun", args, {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, WAFFLE_E2E_GPU: "hardware" },
    })
  try {
    stageDesktop(resolve(source), root)
    run(["install", "--frozen-lockfile"])
    run(["add", "--exact", "@waffle-os/runtime@" + runtime.version])
    run(["run", "typecheck"])
    run(["run", "build"])
    stageProgram(root)
    run(["run", "e2e", SPEC, "--workers=1"].concat(process.argv.slice(2)))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

main()
