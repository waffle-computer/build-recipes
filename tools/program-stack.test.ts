import { describe, expect, test } from "bun:test"
import { PROGRAM_STACK_BYTES, verifyProgramStack } from "./program-stack.ts"

const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
const MEMORY_SECTION = [0x05, 0x03, 0x01, 0x00, 0x20]
const LINKER_DEFAULT_BYTES = 65_536
const SHELL_STACK_BYTES = 8_388_608

function leb128(value: number): number[] {
  const low = value & 0x7f
  const rest = value >>> 7
  // The sign bit of a signed number is the seventh bit of its last byte.
  if (rest === 0 && low < 0x40) return [low]
  return [low | 0x80].concat(leb128(rest))
}

/** A module whose only global is what wasm-ld writes for a stack that starts at `start`. */
function programWithStack(start: number): Uint8Array {
  const globals = [0x01, 0x7f, 0x01, 0x41].concat(leb128(start), [0x0b])
  return new Uint8Array(WASM_HEADER.concat(MEMORY_SECTION, [0x06, globals.length], globals))
}

describe("the stack of a linked program", () => {
  test("the fixture is a valid module", () => {
    expect(WebAssembly.validate(new Uint8Array(programWithStack(PROGRAM_STACK_BYTES)))).toBe(true)
  })

  test.each([PROGRAM_STACK_BYTES, SHELL_STACK_BYTES])("accepts %d bytes", (bytes) => {
    expect(() => verifyProgramStack(programWithStack(bytes), "awk.wasm")).not.toThrow()
  })

  test("refuses the linker's own 64 KiB", () => {
    expect(() => verifyProgramStack(programWithStack(LINKER_DEFAULT_BYTES), "awk.wasm")).toThrow(
      "awk.wasm: the stack has 65536 bytes, fewer than 1048576",
    )
  })

  test("refuses a stack that lies above other data", () => {
    const start = PROGRAM_STACK_BYTES + 90_128
    expect(() => verifyProgramStack(programWithStack(start), "awk.wasm")).toThrow(
      "awk.wasm: the stack starts at 1138704, above other data",
    )
  })

  test("refuses a program without a stack pointer", () => {
    const bytes = new Uint8Array(WASM_HEADER.concat(MEMORY_SECTION))
    expect(() => verifyProgramStack(bytes, "awk.wasm")).toThrow("not a stack pointer")
  })
})
