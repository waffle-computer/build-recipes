import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  ADAPTER,
  CONFIG,
  OBSERVER,
  PROJECT,
  WORKBENCH,
  checkHardwareRun,
  checkSavedModel,
  desktopExecutable,
} from "../desktop/workbench.ts"
import { BLENDER_INSTALL } from "./install.ts"
import { packageRoot, repoRoot, workRoot } from "./lock.ts"

const RECEIPTS = "preparedReceipts: this.platform.image.units.map((unit) => unit.receipt)"
const SPEC = "blender.spec.ts"
const FLAG = "--workbench"
// Last OS before the preload list started requiring a lazy import now static in runtime 0.0.212.
const WORKBENCH_OS = "5fa7c5045e2c3b517c379f5b443391f8c93cb3b6"
const ROOT = "root.tar"

function inputs(args: string[]) {
  const { root, program, receipt } = BLENDER_INSTALL
  if (args[0] !== FLAG) {
    return {
      program: join(root, program),
      receipt: JSON.parse(readFileSync(join(root, receipt), "utf8")),
    }
  }
  const [, dist, archive] = args
  assert.ok(
    dist && archive && args.length === 3,
    "Usage: bun scripts/desktop.ts --workbench DIST ROOT.tar",
  )
  const manifest = JSON.parse(readFileSync(resolve(dist, "blender-program.json"), "utf8"))
  return {
    program: resolve(dist, program),
    receipt: manifest.operations.at(-1).receipt,
    archive: resolve(archive),
    executable: desktopExecutable(),
  }
}

type Inputs = ReturnType<typeof inputs>

/** The desktop admits prepared binaries at boot, before the test opens the shell. */
function stageDesktop(source: string, root: string, input: Inputs) {
  const archive = join(root, "desktop.tar")
  const revision = input.archive ? WORKBENCH_OS : "HEAD"
  execFileSync("git", ["-C", source, "archive", "--output", archive, revision])
  execFileSync("tar", ["-xf", archive, "-C", root])
  const session = join(root, "src/session/session.ts")
  const code = readFileSync(session, "utf8")
  assert.ok(code.includes(RECEIPTS), "Desktop no longer registers program receipts here")
  writeFileSync(
    session,
    code.replace(RECEIPTS, () => RECEIPTS + ".concat(" + JSON.stringify(input.receipt) + ")"),
  )
  const desktop = join(packageRoot, "desktop")
  const tests = join(root, "tests/e2e")
  if (!input.archive) return copyFileSync(join(desktop, SPEC + ".in"), join(tests, SPEC))
  for (const file of [WORKBENCH, "blender-session.ts", "blender-guest.ts"]) {
    copyFileSync(join(desktop, file + ".in"), join(tests, file))
  }
  for (const file of [OBSERVER, "workbench-resources.ts"]) {
    copyFileSync(join(desktop, file), join(tests, file))
  }
  copyFileSync(join(desktop, CONFIG + ".in"), join(root, CONFIG))
}

function stageProgram(root: string, input: Inputs) {
  const files = join(root, "dist/blender")
  mkdirSync(files, { recursive: true })
  const { root: install, program } = BLENDER_INSTALL
  copyFileSync(input.program, join(files, program))
  const archive = join(files, ROOT)
  if (!input.archive)
    return execFileSync("tar", ["-C", install, "--exclude=usr/bin", "-cf", archive, "usr"])
  copyFileSync(input.archive, archive)
  for (const file of [program, ROOT]) {
    const digest = createHash("sha256")
      .update(readFileSync(join(files, file)))
      .digest("hex")
    console.log(digest, file)
    if (file === program) assert.equal(digest, input.receipt.output.sha256)
  }
}

function main() {
  const source = process.env.WAFFLE_OS
  assert.ok(source, "Set WAFFLE_OS to a Waffle OS checkout")
  const args = process.argv.slice(2)
  const input = inputs(args)
  const { runtime } = JSON.parse(readFileSync(resolve(repoRoot, "waffle-sdk.lock.json"), "utf8"))
  mkdirSync(workRoot, { recursive: true })
  const root = mkdtempSync(join(workRoot, "desktop-test-"))
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    execFileSync("bun", args, {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, ...env, WAFFLE_E2E_GPU: "hardware" },
    })
  try {
    stageDesktop(resolve(source), root, input)
    run(["install", "--frozen-lockfile"])
    run(["add", "--exact", "@waffle-os/runtime@" + runtime.version])
    run(["run", "typecheck"])
    run(["run", "build"])
    stageProgram(root, input)
    if (!input.executable) return run(["run", "e2e", SPEC, "--workers=1"].concat(args))
    const output = mkdtempSync(join(workRoot, "workbench-"))
    console.log("Workbench artifacts:", output)
    const report = join(output, "results.json")
    run(
      [
        "run",
        "e2e",
        ADAPTER,
        WORKBENCH,
        "--config",
        CONFIG,
        "--project",
        PROJECT,
        "--workers=1",
        "--forbid-only",
        "--retries=0",
        "--output",
        output,
        "--reporter=list,json",
      ],
      { PLAYWRIGHT_JSON_OUTPUT_FILE: report },
    )
    checkHardwareRun(report)
    checkSavedModel(output, input.executable)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

main()
