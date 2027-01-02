import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  programOptimizationEnvironment,
  programOptimizer,
  programOptimizerPath,
} from "@waffle-os/runtime/tooling"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import lock from "../sources.lock.json" with { type: "json" }

/** Check the tool before starting the long Cargo build. */
export function pinnedOptimizer(): string {
  const executable = programOptimizerPath(resolve(import.meta.dirname, "../../.."), process.env, {
    searchPath: true,
  })
  assert.equal(lock.optimizer.linuxX64Sha256, programOptimizer.linuxX64Sha256)
  assert.equal(
    sha256Hex(readFileSync(executable)),
    lock.optimizer.linuxX64Sha256,
    `Set WASM_OPT to the pinned ${programOptimizer.version} executable`,
  )
  return executable
}

/** Reading the inlined module back lets Binaryen combine more identical bodies. */
export function foldFunctions(executable: string, linked: Uint8Array, build: string): Buffer {
  const scratch = mkdtempSync(join(build, "fold-"))
  try {
    let input = join(scratch, "linked.wasm")
    writeFileSync(input, linked)
    for (const [index, pass] of lock.optimizer.passes.entries()) {
      const output = join(scratch, `pass-${index}.wasm`)
      execFileSync(executable, [input, "-o", output].concat(lock.optimizer.flags, pass), {
        env: programOptimizationEnvironment,
        stdio: "inherit",
      })
      input = output
    }
    const result = readFileSync(input)
    assert.ok(WebAssembly.validate(result), "The optimized program is invalid")
    return result
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
