import { expect, test } from "bun:test"
import { linkedImports } from "./linked-imports/programs.ts"
import { CANONICAL_PROGRAMS, FINDUTILS_PROGRAM_IDS } from "./release-schema.ts"

/** Calls of older C libraries. The kernel refuses a program that imports one, or answers only for old programs. */
const retired = new Set([
  "runtime_fs.cwd_route",
  "runtime_proc.exec_access",
  "runtime_proc.inherited_fd",
  "runtime_proc.interrupted",
  "runtime_proc.job_of",
  "runtime_proc.kill_job",
  "runtime_proc.wait_job",
  "runtime_proc.pipe",
  "runtime_proc.poll",
  "runtime_proc.release_start_status",
  "runtime_proc.start_status",
])

test("release commands omit the retired process imports", () => {
  const commands = new Set(Object.values(CANONICAL_PROGRAMS).flat())
  for (const [key, imports] of linkedImports) {
    const command = key.slice(key.lastIndexOf("/") + 1)
    if (!commands.has(command)) continue
    expect(
      imports.filter((name) => retired.has(name)),
      key,
    ).toEqual([])
    commands.delete(command)
  }
  expect(Array.from(commands)).toEqual([])
})

test("env replaces its image, and find and xargs start and wait for a child", () => {
  expect(linkedImports.get("coreutils-env-rust/env")).toContain("runtime_proc.exec")
  const calls = ["runtime_proc.fork_reserve", "runtime_proc.exec", "runtime_proc.waitid"]
  for (const name of FINDUTILS_PROGRAM_IDS) {
    const imports = linkedImports.get(`findutils-gnu-c/${name}`)
    expect(imports).toEqual(expect.arrayContaining(calls))
  }
})
