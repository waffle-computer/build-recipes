import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import {
  STATIC_LIBRARY_GROUP,
  STATIC_LIBRARY_GROUPS,
  type StaticLibraryGroup,
} from "../tools/static-libraries.ts"
import { LIBRARY_TEST_PART, loadLibraryTests } from "../packages/static-libs/tests/library-tests.ts"
import { singleBunTestFile } from "./run-gate/run-gate.ts"
import { SEPARATE_LIBRARY_TESTS } from "./separate-library-tests.ts"
import { separateTestGate, staticLibraryGates } from "./test-static-libs.ts"

/** The gates of every CI job that tests libraries of a group. */
async function gatesOfGroup(group: StaticLibraryGroup) {
  const gates = await staticLibraryGates(group)
  if (group !== SEPARATE_LIBRARY_TESTS.group) return gates
  const separate = SEPARATE_LIBRARY_TESTS.parts.map((part) => separateTestGate(String(part)))
  return gates.concat(await Promise.all(separate))
}

function expectedParts(library: string, count: number) {
  if (count === 1) return [[library, undefined]]
  return Array.from({ length: count }, (_, index) => [library, String(index + 1)])
}

describe("static library gates", () => {
  for (const group of Object.values(STATIC_LIBRARY_GROUP)) {
    test(`${group} runs every part of each library once, in gates the Bun crash retry covers`, async () => {
      const gates = await gatesOfGroup(group)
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
