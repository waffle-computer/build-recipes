import assert from "node:assert/strict"
import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
import { buildWink } from "../scripts/build-wink.ts"
import { extractBetween, runWasiUnit } from "./wasi-unit.ts"

const TRANSLATION = { NAMED: "NAMED", OTHER: "OTHER" } as const

const ENABLE = /^enable primitive_index;$/m
const BUILTIN_INPUT = /@builtin\(primitive_index\)\s+\w*wink_primitive_index\w*\s*:\s*u32/
const FLAT_INPUT =
  /@location\(5\w?\)\s+@interpolate\(flat[^)]*\)\s+\w*blob_primitive_index\w*\s*:\s*u32/

/** The input under the name the driver gives it is the builtin, and no longer a varying. */
export function assertNamedInputIsBuiltin(wgsl: string): void {
  assert.match(wgsl, ENABLE)
  assert.match(wgsl, BUILTIN_INPUT)
  assert.doesNotMatch(wgsl, /@location\(5/)
}

/** Under any other name it stays the flat varying it is, and the shader needs no extension. */
export function assertOtherInputIsVarying(wgsl: string): void {
  assert.match(wgsl, FLAT_INPUT)
  assert.doesNotMatch(wgsl, ENABLE)
  assert.doesNotMatch(wgsl, /@builtin\(primitive_index\)/)
}

export function runTintPrimitiveIndexUnitSuite(): void {
  const wink = buildWink(WASI_THREADS_TARGET)
  const stdout = runWasiUnit("wink_primitive_index_unit", {
    archives: [wink.libWinkPath, wink.libWinkTintPath],
  })
  const translation = (name: string) =>
    extractBetween(stdout, `=== ${name}_WGSL_BEGIN ===`, `=== ${name}_WGSL_END ===`)
  assertNamedInputIsBuiltin(translation(TRANSLATION.NAMED))
  assertOtherInputIsVarying(translation(TRANSLATION.OTHER))
}
