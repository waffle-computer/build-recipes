import assert from "node:assert/strict"
import { wasiBuildConfiguration, type WasiBuildRecipe } from "@waffle-os/runtime/tooling"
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
const WASM_PAGE_BYTES = 65_536
const GLOBAL_SECTION = 6
const I32_TYPE = 0x7f
const MUTABLE = 1
const I32_CONST = 0x41

/** Where the stack pointer starts: wasm-ld makes it the first global that a program defines. */
function stackStart(bytes: Uint8Array): number | undefined {
  const module = new WasmReader(bytes)
  module.take(WASM_HEADER_BYTES)
  while (!module.isDone) {
    const [section] = module.take(1)
    const content = new WasmReader(module.take(module.number()))
    if (section === GLOBAL_SECTION) return firstGlobal(content)
  }
}

function firstGlobal(globals: WasmReader): number | undefined {
  if (globals.number() === 0) return
  const [type, mutability, operation] = globals.take(3)
  if (type !== I32_TYPE || mutability !== MUTABLE || operation !== I32_CONST) return
  return globals.number()
}

/**
 * Refuses a linked program whose stack is smaller than PROGRAM_STACK_BYTES or not the lowest part
 * of its memory. A stack that starts at address zero stops the program when it overflows. Above
 * other data it would overwrite them, and its start would then be the end of those data plus the
 * stack's size instead of a whole number of pages.
 */
export function verifyProgramStack(bytes: Uint8Array, name: string): void {
  const start = stackStart(bytes)
  assert.ok(start !== undefined, `${name}: the first global is not a stack pointer`)
  assert.ok(
    start >= PROGRAM_STACK_BYTES,
    `${name}: the stack has ${start} bytes, fewer than ${PROGRAM_STACK_BYTES}. Build it with programBuildConfiguration`,
  )
  assert.equal(
    start % WASM_PAGE_BYTES,
    0,
    `${name}: the stack starts at ${start}, above other data. Link it with --stack-first`,
  )
}
