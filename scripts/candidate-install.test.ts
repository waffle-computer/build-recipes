import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pins from "../.github/candidate-sdk.json"
import { checkWasmInputs } from "./candidate-install.ts"

test("a matching source stamp cannot admit a different build of Wafflify", () => {
  const kernel = mkdtempSync(join(tmpdir(), "candidate-stamp-"))
  try {
    const dir = join(kernel, "packages/waffle/interrupt")
    mkdirSync(dir, { recursive: true })
    const stamp = join(dir, "wafflify.input-hash")
    writeFileSync(stamp, "0".repeat(64))
    expect(() => checkWasmInputs(kernel)).toThrow(/source stamp mismatch/)
    writeFileSync(stamp, pins.wasm.wafflify.source)
    writeFileSync(join(dir, "wafflify.wasm"), "same source with other compiler flags")
    expect(() => checkWasmInputs(kernel)).toThrow(/module mismatch/)
  } finally {
    rmSync(kernel, { recursive: true, force: true })
  }
})
