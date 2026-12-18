import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { STATIC_LIBRARY_GROUP, STATIC_LIBRARY_GROUPS } from "../tools/static-libraries.ts"
import { singleBunTestFile } from "./run-gate/run-gate.ts"
import { staticLibraryGates } from "./test-static-libs.ts"

describe("static library gates", () => {
  for (const group of Object.values(STATIC_LIBRARY_GROUP)) {
    test(`${group} runs each library once, in a gate the Bun crash retry covers`, () => {
      const gates = staticLibraryGates(group)
      expect(gates.map((gate) => gate.env?.STATIC_LIBS_ONLY)).toEqual(
        Array.from(STATIC_LIBRARY_GROUPS[group]),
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
