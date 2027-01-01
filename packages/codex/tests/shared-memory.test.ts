import assert from "node:assert/strict"
import { test } from "node:test"
import { withSharedMemory } from "../scripts/shared-memory.ts"

const MIB = 1024 * 1024
const PAGES_PER_MIB = 16
/** Imports a function, a table, a global and then a shared memory of 1 to 512 pages, and has an empty section behind them. */
const program = Uint8Array.from([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 2, 31, 4, 1, 0x6d, 1, 0x66, 0, 0, 1, 0x6d,
  1, 0x74, 1, 0x70, 0, 1, 1, 0x6d, 1, 0x67, 3, 0x7f, 0, 1, 0x6d, 1, 0x6d, 2, 3, 1, 0x80, 4, 3, 1, 0,
])

async function start(bytes: Uint8Array, initial: number, maximum: number) {
  const memory = new WebAssembly.Memory({ initial, maximum, shared: true })
  const m = {
    f() {},
    t: new WebAssembly.Table({ initial: 1, element: "anyfunc" }),
    g: 7,
    m: memory,
  }
  return WebAssembly.instantiate(await WebAssembly.compile(bytes as Uint8Array<ArrayBuffer>), { m })
}

test("the engine asks for the new limits, and everything else is as before", async () => {
  await start(program, 1, 512)
  const changed = withSharedMemory(program, { initialBytes: 272 * MIB, maximumBytes: 1024 * MIB })
  await start(changed, 272 * PAGES_PER_MIB, 1024 * PAGES_PER_MIB)
  await assert.rejects(start(changed, 1, 512), WebAssembly.LinkError)
  assert.deepEqual(Array.from(changed.subarray(-3)), Array.from(program.subarray(-3)))
})

test("limits that no engine or program can have are refused", () => {
  const change = (initialBytes: number, maximumBytes: number) => () =>
    withSharedMemory(program, { initialBytes, maximumBytes })
  assert.throws(change(1, MIB), /whole number of pages/)
  assert.throws(change(2 * MIB, MIB))
  assert.throws(change(0, MIB), /begins with 1 pages already/)
  assert.throws(change(MIB, 4097 * MIB), /65536 pages at most/)
})

test("a program without a shared memory is refused", () => {
  const limits = { initialBytes: MIB, maximumBytes: MIB }
  assert.throws(() => withSharedMemory(program.subarray(0, 14), limits), /imports nothing/)
  const onlyFunction = Uint8Array.from([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 2, 7, 1, 1, 0x6d, 1, 0x66, 0, 0,
  ])
  assert.throws(() => withSharedMemory(onlyFunction, limits), /imports 0 memories/)
})

/** A program that imports only what `entries` describe. */
function importing(...entries: readonly (readonly number[])[]): Uint8Array {
  const contents = [entries.length].concat(entries.flat())
  return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 2, contents.length].concat(contents))
}

test("a program that the rewrite could misread is refused", () => {
  const limits = { initialBytes: MIB, maximumBytes: MIB }
  const memory = (name: number, maximum: readonly number[]) =>
    [1, 0x6d, 1, name, 2, 3, 1].concat(maximum)
  withSharedMemory(importing(memory(0x6d, [2])), limits)
  const two = importing(memory(0x6d, [2]), memory(0x6e, [2]))
  assert.throws(() => withSharedMemory(two, limits), /not valid|imports 2 memories/)
  const ownToo = Buffer.concat([importing(memory(0x6d, [2])), Uint8Array.of(5, 3, 1, 0, 1)])
  assert.throws(() => withSharedMemory(ownToo, limits), /not valid|1 memories of its own/)
  const overflowing = importing(memory(0x6d, [0x80, 0x80, 0x80, 0x80, 0x10]))
  assert.throws(() => withSharedMemory(overflowing, limits), /not valid/)
})
