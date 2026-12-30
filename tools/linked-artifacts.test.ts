import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ProgramOptimizationLevel,
  WASI_THREADS_TARGET,
  wasiTarget,
} from "@waffle-os/runtime/tooling"
import {
  assertThreadMemoryMaximum,
  BLENDER_THREAD_MAXIMUM_PAGES,
  findLinkedRoute,
  FORK_PROFILE,
  guestVerification,
  LINKED_ARTIFACTS,
  verifyLinkedInventoryArtifacts,
  verifyProgramImports,
} from "./linked-artifacts.ts"
import { linkedImports } from "./linked-imports/programs.ts"
import {
  BLENDER_LINKED_ROUTE_ID,
  BLENDER_PROGRAM_ID,
  CANONICAL_FAMILIES,
  CANONICAL_PROGRAM_COUNT,
  CANONICAL_PROGRAMS,
  FAMILY,
  RELEASE_FAMILIES,
  RELEASE_PROGRAMS,
  THREADED_PROGRAM_IDS,
} from "./release-schema.ts"

describe("linked program import contracts", () => {
  test("matches every release (family, programId, target) pair and enforces route-owned fork policy", () => {
    const families = new Set(LINKED_ARTIFACTS.map((route) => route.packageName))
    const actualFamilies = Array.from(families)
    actualFamilies.sort()
    const expectedFamilies = Array.from(RELEASE_FAMILIES)
    expectedFamilies.sort()
    expect(actualFamilies).toEqual(expectedFamilies)

    let canonicalCount = 0
    for (const family of CANONICAL_FAMILIES) {
      canonicalCount += CANONICAL_PROGRAMS[family].length
    }
    expect(canonicalCount).toBe(CANONICAL_PROGRAM_COUNT)

    const declaredKeys = new Set<string>()
    for (const family of RELEASE_FAMILIES) {
      for (const programId of RELEASE_PROGRAMS[family]) {
        const expectedTarget = THREADED_PROGRAM_IDS.has(programId)
          ? WASI_THREADS_TARGET
          : wasiTarget
        const route = findLinkedRoute(family, programId, expectedTarget)
        expect(route).toBeDefined()
        expect(route!.commands).toContain(programId)
        const key = `${route!.id}/${programId}`
        expect(linkedImports.has(key)).toBe(true)
        declaredKeys.add(key)
      }
    }
    const actualKeys = Array.from(linkedImports.keys())
    actualKeys.sort()
    const expectedKeys = Array.from(declaredKeys)
    expectedKeys.sort()
    expect(actualKeys).toEqual(expectedKeys)

    const blenderRoute = findLinkedRoute(FAMILY.BLENDER, BLENDER_PROGRAM_ID, WASI_THREADS_TARGET)
    expect(blenderRoute?.id).toBe(BLENDER_LINKED_ROUTE_ID)
    expect(blenderRoute?.threadMaximumPages).toBe(BLENDER_THREAD_MAXIMUM_PAGES)
    expect(blenderRoute?.forkProfile).toBeUndefined()

    // Distinguishes private threaded raw input "rg" from public command "rg-threads".
    const rgThreaded = findLinkedRoute("ripgrep", "rg-threads", WASI_THREADS_TARGET)
    expect(rgThreaded?.id).toBe("ripgrep-threads-rust")
    expect(rgThreaded?.commands).toEqual(["rg-threads"])
    expect(findLinkedRoute("ripgrep", "rg", WASI_THREADS_TARGET)?.id).toBe("ripgrep-threads-rust")
    expect(findLinkedRoute("ripgrep", "rg", wasiTarget)?.id).toBe("ripgrep-rust")

    // Git route owns forkProfile directly on the route contract.
    expect(findLinkedRoute("git-wasi", "git", wasiTarget)).toBeUndefined()
    const gitRoute = findLinkedRoute("git-wasi", "git", WASI_THREADS_TARGET)
    expect(gitRoute?.forkProfile).toBe(FORK_PROFILE.CONTINUATION)
  })

  test("only bash is finished for speed", () => {
    const levels = LINKED_ARTIFACTS.flatMap(({ id, optimizationLevel }) =>
      optimizationLevel ? [[id, optimizationLevel]] : [],
    )
    expect(levels).toEqual([["bash-gnu-c", ProgramOptimizationLevel.Speed]])
  })

  test("btop has only a shared 512-page thread route without fork", () => {
    expect(findLinkedRoute("btop", "btop", wasiTarget)).toBeUndefined()
    const route = findLinkedRoute("btop", "btop", WASI_THREADS_TARGET)!
    expect(route.id).toBe("btop-upstream-cxx")
    expect(route.commands).toEqual(["btop"])
    expect(guestVerification(route)).toEqual({
      target: WASI_THREADS_TARGET,
      profile: "shared",
      threadMaximumPages: 512,
    })
    expect(linkedImports.get("btop-upstream-cxx/btop")).toContain("runtime_fs.sysinfo")
  })

  test("rejects unknown routes and empty Wasm modules on both verifyProgramImports and verifyLinkedInventoryArtifacts", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-linked-test-"))
    try {
      const wasmPath = join(scratch, "empty.wasm")
      writeFileSync(wasmPath, new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))
      expect(() => verifyProgramImports("unknown", "nope", wasmPath)).toThrow(
        /Unknown program contract/,
      )
      expect(() => verifyProgramImports("jq", "jq", wasmPath)).toThrow(/Retained function imports/)
      expect(() =>
        verifyLinkedInventoryArtifacts([{ routeId: "git-wasi-upstream-c", wasmPath }]),
      ).toThrow(/Non-function imports/)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test("assertThreadMemoryMaximum verifies arbitrary shared-memory page caps including Blender 0xF0000000", () => {
    const encodeU32 = (value: number): number[] => {
      const out: number[] = []
      let current = value >>> 0
      do {
        let byte = current & 0x7f
        current >>>= 7
        if (current !== 0) byte |= 0x80
        out.push(byte)
      } while (current !== 0)
      return out
    }
    const buildSharedMemoryWasm = (initialPages: number, maxPages: number): Uint8Array => {
      const encStr = (text: string) => [text.length].concat(Array.from(Buffer.from(text, "utf8")))
      const importPayload = [0x01].concat(
        encStr("env"),
        encStr("memory"),
        [0x02, 0x03],
        encodeU32(initialPages),
        encodeU32(maxPages),
      )
      return new Uint8Array(
        [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x02].concat(
          encodeU32(importPayload.length),
          importPayload,
        ),
      )
    }
    const blenderMaxPages = 0xf0000000 / 65536
    const blenderWasm = buildSharedMemoryWasm(16384, blenderMaxPages)
    expect(() => assertThreadMemoryMaximum(blenderWasm, blenderMaxPages, "blender")).not.toThrow()
    expect(() => assertThreadMemoryMaximum(blenderWasm, 4096, "blender")).toThrow(
      /blender threaded memory maximum differs from the linked route/,
    )
  })
})
