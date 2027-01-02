import assert from "node:assert/strict"
import { wasiBuildConfiguration, type WasiBuildRecipe } from "@waffle-os/runtime/tooling"
import { LINKED_LIBRARY, systemLibrary } from "../notices/library-notices.ts"
import type { KnownFamily } from "../release-schema.ts"
import { WasmReader } from "./wasm-reader.ts"

/**
 * The C stack every program gets. wasm-ld reserves only 64 KiB unless told otherwise, where Linux
 * gives 8 MiB, so an ordinary nested input would stop the program with an out-of-bounds access.
 * It is also what rustc gives every Rust program.
 */
export const PROGRAM_STACK_BYTES = 1_048_576

/** The linker takes the last stack size it reads, so a recipe can still name a larger one. */
export const PROGRAM_STACK_LINK_FLAG = `-Wl,-z,stack-size=${PROGRAM_STACK_BYTES}`

type ProgramBuildOptions = Parameters<typeof wasiBuildConfiguration>[1]

/** Waffle's build configuration with the program stack in front of its link flags. */
export function programBuildConfiguration(recipe: WasiBuildRecipe, options?: ProgramBuildOptions) {
  const config = wasiBuildConfiguration(recipe, options)
  return {
    ...config,
    cLinkFlags: [PROGRAM_STACK_LINK_FLAG].concat(config.cLinkFlags),
    cxxLinkFlags: [PROGRAM_STACK_LINK_FLAG].concat(config.cxxLinkFlags),
  }
}

const WASM_HEADER_BYTES = 8
const IMPORT_SECTION = 2
const GLOBAL_SECTION = 6
const FUNCTION_IMPORT = 0
const MEMORY_IMPORT = 2
const SHARED_WITH_MAXIMUM = 3
const I32_TYPE = 0x7f
const MUTABLE = 1
const I32_CONST = 0x41

function sectionContent(bytes: Uint8Array, wanted: number): WasmReader | undefined {
  const module = new WasmReader(bytes)
  module.take(WASM_HEADER_BYTES)
  while (!module.isDone) {
    const [section] = module.take(1)
    const content = module.take(module.number())
    if (section === wanted) return new WasmReader(content)
  }
}

/** Where the stack pointer starts: wasm-ld makes it the first global that a program defines. */
function stackStart(bytes: Uint8Array): number | undefined {
  const globals = sectionContent(bytes, GLOBAL_SECTION)
  if (globals === undefined || globals.number() === 0) return
  const [type, mutability, operation] = globals.take(3)
  if (type !== I32_TYPE || mutability !== MUTABLE || operation !== I32_CONST) return
  return globals.number()
}

/** A new memory of the size that a program with threads imports. */
function importedMemory(bytes: Uint8Array): WebAssembly.Memory | undefined {
  const imports = sectionContent(bytes, IMPORT_SECTION)
  if (imports === undefined) return
  for (let left = imports.number(); left > 0; left -= 1) {
    imports.take(imports.number()) // the module's name
    imports.take(imports.number()) // the import's name
    const kind: number = imports.number()
    if (kind === MEMORY_IMPORT) return sharedMemory(imports)
    assert.equal(kind, FUNCTION_IMPORT, "A program imports only functions and its memory")
    imports.number() // the function's type
  }
}

function sharedMemory(limits: WasmReader): WebAssembly.Memory {
  assert.equal(limits.number(), SHARED_WITH_MAXIMUM, "An imported memory is shared and has a limit")
  return new WebAssembly.Memory({
    initial: limits.number(),
    maximum: limits.number(),
    shared: true,
  })
}

/**
 * The program's memory as it is before its first instruction. Data of a program with threads have
 * no address in the file, because the linker writes code that puts them in place.
 */
function initialMemory(module: WebAssembly.Module, bytes: Uint8Array): Uint8Array {
  const memory = importedMemory(bytes)
  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {}
  for (const entry of WebAssembly.Module.imports(module)) {
    const names = (imports[entry.module] ??= {})
    names[entry.name] = entry.kind === "memory" ? memory! : goOn
  }
  const exported = new WebAssembly.Instance(module, imports).exports["memory"]
  const used = memory ?? exported
  assert.ok(used instanceof WebAssembly.Memory, "The program has no memory")
  return new Uint8Array(used.buffer)
}

/** An instrumented program can ask its host while it puts its data in place, and zero lets it go on. */
function goOn(): number {
  return 0
}

/**
 * Refuses a linked program whose stack is smaller than PROGRAM_STACK_BYTES or doesn't come first in
 * its memory.
 *
 * wasm-ld knows two layouts. With the stack first, it reaches from address zero to the stack
 * pointer, and an overflow stops the program. With the stack after the data, an overflow silently
 * overwrites them, and the file doesn't say where they end, so nobody can tell the stack's size.
 * The lowest data in memory tell the two apart. Both are the same with threads, whose own stacks
 * come from the heap and have no such stop.
 *
 * It reads the program as the linker wrote it: a packed one leaves its data's start to the runtime.
 */
export function verifyProgramStack(
  family: KnownFamily,
  module: WebAssembly.Module,
  bytes: Uint8Array,
  name: string,
): void {
  // Go's linker leaves the stack pointer at zero. Its runtime grows stacks on the heap.
  if (systemLibrary(family) === LINKED_LIBRARY.GO_STD) return
  const size = stackStart(bytes)
  assert.ok(size !== undefined, `${name}: the first global is not a stack pointer`)
  const lowestData = initialMemory(module, bytes).findIndex((byte) => byte !== 0)
  assert.ok(lowestData >= 0, `${name}: the program has no data that show where its stack lies`)
  assert.ok(
    lowestData >= size,
    `${name}: data at ${lowestData} lie below the stack, so its size is unknown and an overflow would overwrite them. Link it with --stack-first`,
  )
  assert.ok(
    size >= PROGRAM_STACK_BYTES,
    `${name}: the stack has ${size} bytes, fewer than ${PROGRAM_STACK_BYTES}. Build it with programBuildConfiguration`,
  )
}
