import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { SHARDED_LIBRARY_TEST_FILES } from "../packages/static-libs/tests/sharded-libraries.ts"
import { STATIC_LIBRARY_GROUP, STATIC_LIBRARY_GROUPS } from "../tools/static-libraries.ts"
import { singleBunTestFile } from "./run-gate/run-gate.ts"
import { staticLibraryGates } from "./test-static-libs.ts"

describe("static library gates", () => {
  for (const group of Object.values(STATIC_LIBRARY_GROUP)) {
    test(`${group} runs each library and shard once, in gates the Bun crash retry covers`, () => {
      const gates = staticLibraryGates(group)
      const libraries = STATIC_LIBRARY_GROUPS[group]
      const shards = libraries.flatMap((library) => SHARDED_LIBRARY_TEST_FILES[library] ?? [])
      expect(gates.flatMap((gate) => gate.env?.STATIC_LIBS_ONLY ?? [])).toEqual(
        Array.from(libraries),
      )
      expect(gates).toHaveLength(libraries.length + shards.length)

      const files = gates.map(singleBunTestFile)
      for (const shard of shards) expect(files.filter((file) => file === shard)).toHaveLength(1)
      for (const [index, file] of files.entries()) {
        expect(file).toBeDefined()
        expect(existsSync(join(gates[index]?.cwd ?? "", file ?? ""))).toBe(true)
        expect(gates[index]?.hangCapMs).toBeGreaterThan(0)
      }
    })
  }
})
