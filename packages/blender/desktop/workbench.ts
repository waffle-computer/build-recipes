import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { accessSync, constants, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type { JSONReport } from "playwright/types/testReporter"
import { packageRoot } from "../scripts/lock.ts"

export const WORKBENCH = "blender-workbench.spec.ts"
export const ADAPTER = "hardware-gpu.spec.ts"
export const OBSERVER = "blender-workbench.py"
export const CONFIG = "workbench.config.ts"
export const PROJECT = "chromium-hw"

const CHECKS = [
  [ADAPTER, "real WebGPU adapter backs the page and display Workers"],
  [WORKBENCH, "Blender Workbench edits survive quit and reopen"],
] as const

export function desktopExecutable() {
  const program = process.env.BLENDER_DESKTOP
  assert.ok(program, "Set BLENDER_DESKTOP to the official Blender 5.2.6 executable")
  accessSync(program, constants.X_OK)
  return resolve(program)
}

/** A zero exit also permits skips and a filter that selects just one spec. */
export function checkHardwareRun(file: string) {
  const report: JSONReport = JSON.parse(readFileSync(file, "utf8"))
  assert.deepEqual(report.errors, [])
  assert.equal(report.suites.length, CHECKS.length)
  for (const [name, title] of CHECKS) {
    const suite = report.suites.find((s) => s.file === name)
    const spec = suite?.specs[0]
    assert.ok(spec && suite?.specs.length === 1, `Expected one test in ${name}`)
    assert.equal(spec.title, title)
    const test = spec.tests[0]
    assert.ok(test && spec.tests.length === 1, `Expected one project for ${name}`)
    assert.equal(test.projectName, PROJECT)
    assert.equal(test.status, "expected")
    const result = test.results[0]
    assert.ok(result && test.results.length === 1, `Expected one attempt for ${name}`)
    assert.equal(result.status, "passed")
    assert.equal(result.retry, 0)
    assert.deepEqual(result.errors, [])
  }
}

export function checkSavedModel(directory: string, executable: string) {
  const settings = join(directory, "settings")
  mkdirSync(settings)
  const output = execFileSync(
    executable,
    [
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "-t",
      "2",
      join(directory, "workbench.blend"),
      "--python-exit-code",
      "1",
      "--python",
      join(packageRoot, "desktop", OBSERVER),
      "--",
      join(directory, "model.json"),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, BLENDER_USER_RESOURCES: settings, PYTHONDONTWRITEBYTECODE: "1" },
    },
  )
  writeFileSync(join(directory, "desktop.log"), output)
  assert.match(output, /^Desktop model matches /m)
  console.log(output)
}
