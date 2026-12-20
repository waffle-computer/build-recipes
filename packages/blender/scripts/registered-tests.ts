import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BLENDER_PROGRAM } from "./options.ts"

const TRACE_SCRIPT = join(import.meta.dirname, "registered-tests.cmake")
const ADD_TEST = "add_test"
/** Blender 5.2.6 with the pinned tests/files tree and this recipe's features, before filtering. */
const REGISTERED_TEST_COUNT = 607

/** One test of Blender's own CTest list: the arguments it starts Blender with. */
export interface RegisteredTest {
  readonly name: string
  readonly args: readonly string[]
}

function registrations(trace: string): RegisteredTest[] {
  const tests: RegisteredTest[] = []
  for (const line of trace.trimEnd().split("\n")) {
    const entry = JSON.parse(line) as { cmd?: string; args?: string[] }
    if (entry.cmd !== ADD_TEST) continue
    const [name, executable, ...args] = entry.args ?? []
    assert.ok(name, "Missing CTest name")
    assert.equal(executable, BLENDER_PROGRAM, `${name} starts another program`)
    tests.push({ name, args })
  }
  return tests
}

export function readCTestCommands(build: string, cmake: string): readonly RegisteredTest[] {
  const scratch = mkdtempSync(join(tmpdir(), "blender-ctest-"))
  try {
    const trace = join(scratch, "commands.jsonl")
    execFileSync(
      cmake,
      ["--trace-expand", "--trace-format=json-v1", `--trace-redirect=${trace}`, "-P", TRACE_SCRIPT],
      { cwd: build },
    )
    return registrations(readFileSync(trace, "utf8"))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export function registeredTests(build: string, cmake: string): readonly RegisteredTest[] {
  const tests = readCTestCommands(build, cmake)
  assert.equal(
    tests.length,
    REGISTERED_TEST_COUNT,
    `Expected ${REGISTERED_TEST_COUNT} Blender tests, found ${tests.length}. Run bun packages/blender/scripts/cli.ts test-data before install.`,
  )
  assert.equal(new Set(tests.map(({ name }) => name)).size, tests.length, "Duplicate CTest name")
  console.log(`Registered ${tests.length} Blender background tests`)
  return tests
}
