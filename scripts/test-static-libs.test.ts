import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { STATIC_LIBRARY_GROUP, STATIC_LIBRARY_GROUPS } from "../tools/static-libraries.ts"
import { LIBRARY_TEST_PART, loadLibraryTests } from "../packages/static-libs/tests/library-tests.ts"
import type { GateCommand } from "./build-family-specs.ts"
import { defaultGateRunnerOptions, singleBunTestFile } from "./run-gate/run-gate.ts"
import { runGates, staticLibraryGates } from "./test-static-libs.ts"

function expectedParts(library: string, count: number) {
  if (count === 1) return [[library, undefined]]
  return Array.from({ length: count }, (_, index) => [library, String(index + 1)])
}

describe("static library gates", () => {
  for (const group of Object.values(STATIC_LIBRARY_GROUP)) {
    test(`${group} runs every part of each library once, in gates the Bun crash retry covers`, async () => {
      const gates = await staticLibraryGates(group)
      const libraries = STATIC_LIBRARY_GROUPS[group]
      const parts = await Promise.all(libraries.map(loadLibraryTests))
      expect(gates.map(({ env }) => [env?.STATIC_LIBS_ONLY, env?.[LIBRARY_TEST_PART]])).toEqual(
        libraries.flatMap((library, index) => expectedParts(library, parts[index]?.length ?? 0)),
      )
      for (const gate of gates) {
        const file = singleBunTestFile(gate)
        expect(file).toBeDefined()
        expect(existsSync(join(gate.cwd, file ?? ""))).toBe(true)
        expect(gate.hangCapMs).toBeGreaterThan(0)
      }
    })
  }
})

describe("running gates", () => {
  /** Only a hang reaches this. */
  const HANG_CAP_MS = 60_000
  const quiet = { ...defaultGateRunnerOptions, mirrorOutput: false }
  let scratch: string

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "static-library-gates-"))
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  function gate(name: string, script: string): GateCommand {
    return { name, command: "sh", args: ["-c", script], cwd: scratch, hangCapMs: HANG_CAP_MS }
  }

  test("runs as many at once as asked", async () => {
    // Each waits for the file of the other, so neither ends unless both run.
    const meet = (own: string, other: string) =>
      gate(own, `: > ${own}; until [ -e ${other} ]; do sleep 0.01; done`)
    const gates = await runGates([meet("a", "b"), meet("b", "a")], 2, quiet)
    expect(gates.map(({ name }) => name).toSorted()).toEqual(["a", "b"])
  })

  test("runs one at a time when asked for one", async () => {
    // mkdir fails when another gate has the folder.
    const alone = (name: string) => gate(name, "mkdir busy && sleep 0.05 && rmdir busy")
    const gates = await runGates(["a", "b", "c"].map(alone), 1, quiet)
    expect(gates.map(({ name }) => name)).toEqual(["a", "b", "c"])
  })

  test("runs every gate and reports every failure", async () => {
    const steps = ["a", "b", "c", "d"].map((name) =>
      gate(name, `: > ${name}; case ${name} in a|c) exit 3; esac`),
    )
    const error = await runGates(steps, 2, quiet).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(AggregateError)
    const messages = (error as AggregateError).errors.map(String).toSorted()
    expect(messages).toHaveLength(2)
    expect(messages[0]).toContain("Gate a failed")
    expect(messages[1]).toContain("Gate c failed")
    expect(readdirSync(scratch).toSorted()).toEqual(["a", "b", "c", "d"])
  })
})
