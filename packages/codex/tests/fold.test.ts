import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { foldFunctions, pinnedOptimizer } from "../scripts/fold.ts"
import { withoutNames } from "../scripts/names.ts"

const twins = `(module
  (func $first (export "one") (result i32) (i32.const 42))
  (func $second (export "two") (result i32) (i32.const 42))
  (table (export "slots") 2 funcref)
  (elem (i32.const 0) $first $second))`

function inspect(bytes: Uint8Array) {
  const module = new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>)
  const { one, two, slots } = new WebAssembly.Instance(module).exports
  assert.ok(typeof one === "function" && typeof two === "function")
  assert.ok(slots instanceof WebAssembly.Table)
  assert.equal(slots.length, 2)
  assert.equal(slots.get(0), one)
  assert.equal(slots.get(1), two)
  assert.equal(one(), 42)
  assert.equal(two(), 42)
  return { one, two, names: WebAssembly.Module.customSections(module, "name") }
}

test("folding shares one function and name but preserves both exports and table slots", () => {
  const optimizer = pinnedOptimizer()
  const input = execFileSync(optimizer, ["-", "-g", "--vacuum", "-o", "-"], { input: twins })
  const before = inspect(input)
  assert.notEqual(before.one, before.two)
  const folded = foldFunctions(optimizer, input, tmpdir())
  const after = inspect(folded)
  assert.equal(after.one, after.two)
  assert.equal(after.names.length, 1)
  // Function name subsection with exactly one entry at index zero.
  assert.deepEqual(
    new Uint8Array(after.names[0]),
    Uint8Array.of(1, 8, 1, 0, 5, ...Buffer.from("first")),
  )
  const stripped = inspect(withoutNames(folded))
  assert.equal(stripped.one, stripped.two)
  assert.equal(stripped.names.length, 0)
})
