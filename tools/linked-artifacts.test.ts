import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
import { LINKED_ARTIFACTS, verifyProgramImports } from "./linked-artifacts.ts"
import { linkedImports } from "./linked-imports.ts"
import { CANONICAL_FAMILIES } from "./release-schema.ts"

describe("linked program import contracts", () => {
  test("covers all 11 canonical families including threaded dd and rg-threads with bidirectional import rows", () => {
    const families = new Set(LINKED_ARTIFACTS.map((route) => route.packageName))
    expect(Array.from(families).toSorted()).toEqual(Array.from(CANONICAL_FAMILIES).toSorted())

    const declaredKeys = new Set<string>()
    for (const route of LINKED_ARTIFACTS) {
      for (const command of route.commands) {
        const key = `${route.id}/${command}`
        expect(linkedImports.has(key)).toBe(true)
        declaredKeys.add(key)
      }
    }
    expect(Array.from(linkedImports.keys()).toSorted()).toEqual(Array.from(declaredKeys).toSorted())

    const threadedRoutes = LINKED_ARTIFACTS.filter((route) => route.target === WASI_THREADS_TARGET)
    expect(threadedRoutes.map((route) => route.id).toSorted()).toEqual([
      "coreutils-dd-threads-rust",
      "ripgrep-threads-rust",
    ])
    const rgThreadsRoute = threadedRoutes.find((route) => route.id === "ripgrep-threads-rust")
    expect(rgThreadsRoute?.commands).toContain("rg-threads")
  })

  test("rejects unknown family routes and mismatched imports on real Wasm bytes", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-linked-test-"))
    try {
      const wasmPath = join(scratch, "minimal.wasm")
      // Minimal valid Wasm module with zero imports.
      writeFileSync(wasmPath, new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))
      expect(() => verifyProgramImports("unknown", "nope", wasmPath)).toThrow(
        /Unknown program contract/,
      )
      expect(() => verifyProgramImports("jq", "jq", wasmPath)).toThrow(/Retained function imports/)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
