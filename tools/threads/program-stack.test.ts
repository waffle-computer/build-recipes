import { describe, expect, test } from "bun:test"
import { LINKED_LIBRARY, systemLibrary } from "../notices/library-notices.ts"
import { FAMILY } from "../release-schema.ts"
import { PROGRAM_STACK_BYTES, verifyProgramStack } from "./program-stack.ts"

/**
 * Small programs as wasm-ld wrote them, one for each place and size of the stack. Each was built from
 *
 *   char zeros[BSS];
 *   char word[] = "data";
 *   __attribute__((export_name("fill"))) int fill(unsigned bytes) {
 *     volatile char frame[bytes];
 *     while (bytes--) frame[bytes] = 1;
 *     return zeros[sizeof zeros - 1] + (word[0] != 'd');
 *   }
 *
 * with WASI SDK 35: clang -Oz -nostdlib --no-wasm-opt -Wl,--no-entry,--strip-all, the named stack
 * flags and, with threads, -pthread -Wl,--import-memory,--shared-memory,--max-memory=268435456.
 *
 * - first: --stack-first -z stack-size=1048576
 * - larger: --stack-first -z stack-size=1048592
 * - small: --stack-first -z stack-size=65536
 * - after: --no-stack-first -z stack-size=1048576
 * - above: --no-stack-first -z stack-size=65536, with so many zeros that the stack ends at 1 MiB
 */
const LINKED_STACKS = {
  plain: {
    first:
      "AGFzbQEAAAABBgFgAX8BfwMCAQAEBQFwAQEBBQMBABEGCQF/AUGAgMAACwcRAgZtZW1vcnkCAARmaWxsAAAKWQFXAQF/I4CAgIAAIgEaIAEgAEEPakFwcWsiARogAUF/aiEBAkADQCAARQ0BIAEgAGpBAToAACAAQX9qIQAMAAsLQQAtAICAwIAAQeQAR0EALADPgMCAAGoLCw4BAEGAgMAACwVkYXRhAA==",
    larger:
      "AGFzbQEAAAABBgFgAX8BfwMCAQAEBQFwAQEBBQMBABEGCQF/AUGQgMAACwcRAgZtZW1vcnkCAARmaWxsAAAKWQFXAQF/I4CAgIAAIgEaIAEgAEEPakFwcWsiARogAUF/aiEBAkADQCAARQ0BIAEgAGpBAToAACAAQX9qIQAMAAsLQQAtAJCAwIAAQeQAR0EALADfgMCAAGoLCw4BAEGQgMAACwVkYXRhAA==",
    small:
      "AGFzbQEAAAABBgFgAX8BfwMCAQAEBQFwAQEBBQMBAAIGCAF/AUGAgAQLBxECBm1lbW9yeQIABGZpbGwAAApZAVcBAX8jgICAgAAiARogASAAQQ9qQXBxayIBGiABQX9qIQECQANAIABFDQEgASAAakEBOgAAIABBf2ohAAwACwtBAC0AgICEgABB5ABHQQAsAM+AhIAAagsLDQEAQYCABAsFZGF0YQA=",
    after:
      "AGFzbQEAAAABBgFgAX8BfwMCAQAEBQFwAQEBBQMBABEGCQF/AUHQiMAACwcRAgZtZW1vcnkCAARmaWxsAAAKWQFXAQF/I4CAgIAAIgEaIAEgAEEPakFwcWsiARogAUF/aiEBAkADQCAARQ0BIAEgAGpBAToAACAAQX9qIQAMAAsLQQAtAICIgIAAQeQAR0EALADPiICAAGoLCwwBAEGACAsFZGF0YQA=",
    above:
      "AGFzbQEAAAABBgFgAX8BfwMCAQAEBQFwAQEBBQMBABAGCQF/AUGAgMAACwcRAgZtZW1vcnkCAARmaWxsAAAKWQFXAQF/I4CAgIAAIgEaIAEgAEEPakFwcWsiARogAUF/aiEBAkADQCAARQ0BIAEgAGpBAToAACAAQX9qIQAMAAsLQQAtAICIgIAAQeQAR0EALAD+/7uAAGoLCwwBAEGACAsFZGF0YQA=",
  },
  threads: {
    first:
      "AGFzbQEAAAABCQJgAABgAX8BfwIRAQNlbnYGbWVtb3J5AgMRgCADAwIAAQQFAXABAQEGDgJ/AUGAgMAAC38BQQALBwgBBGZpbGwAAQgBAAwBAQq7AQJhAAJAAkACQEHQgMAAQQBBAf5IAgAOAgABAgtBgIDAAEEAQQX8CAAAQZCAwABBAEHAAPwLAEHQgMAAQQL+FwIAQdCAwABBf/4AAgAaDAELQdCAwABBAUJ//gECABoL/AkAC1cBAX8jgICAgAAiARogASAAQQ9qQXBxayIBGiABQX9qIQECQANAIABFDQEgASAAakEBOgAAIABBf2ohAAwACwtBAC0AgIDAgABB5ABHQQAsAM+AwIAAagsLCAEBBWRhdGEA",
    larger:
      "AGFzbQEAAAABCQJgAABgAX8BfwIRAQNlbnYGbWVtb3J5AgMRgCADAwIAAQQFAXABAQEGDgJ/AUGQgMAAC38BQQALBwgBBGZpbGwAAQgBAAwBAQq7AQJhAAJAAkACQEHggMAAQQBBAf5IAgAOAgABAgtBkIDAAEEAQQX8CAAAQaCAwABBAEHAAPwLAEHggMAAQQL+FwIAQeCAwABBf/4AAgAaDAELQeCAwABBAUJ//gECABoL/AkAC1cBAX8jgICAgAAiARogASAAQQ9qQXBxayIBGiABQX9qIQECQANAIABFDQEgASAAakEBOgAAIABBf2ohAAwACwtBAC0AkIDAgABB5ABHQQAsAN+AwIAAagsLCAEBBWRhdGEA",
    small:
      "AGFzbQEAAAABCQJgAABgAX8BfwIRAQNlbnYGbWVtb3J5AgMCgCADAwIAAQQFAXABAQEGDQJ/AUGAgAQLfwFBAAsHCAEEZmlsbAABCAEADAEBCrUBAlsAAkACQAJAQdCABEEAQQH+SAIADgIAAQILQYCABEEAQQX8CAAAQZCABEEAQcAA/AsAQdCABEEC/hcCAEHQgARBf/4AAgAaDAELQdCABEEBQn/+AQIAGgv8CQALVwEBfyOAgICAACIBGiABIABBD2pBcHFrIgEaIAFBf2ohAQJAA0AgAEUNASABIABqQQE6AAAgAEF/aiEADAALC0EALQCAgISAAEHkAEdBACwAz4CEgABqCwsIAQEFZGF0YQA=",
    after:
      "AGFzbQEAAAABCQJgAABgAX8BfwIRAQNlbnYGbWVtb3J5AgMRgCADAwIAAQQFAXABAQEGDgJ/AUHgiMAAC38BQQALBwgBBGZpbGwAAQgBAAwBAQqvAQJVAAJAAkACQEHQCEEAQQH+SAIADgIAAQILQYAIQQBBBfwIAABBkAhBAEHAAPwLAEHQCEEC/hcCAEHQCEF//gACABoMAQtB0AhBAUJ//gECABoL/AkAC1cBAX8jgICAgAAiARogASAAQQ9qQXBxayIBGiABQX9qIQECQANAIABFDQEgASAAakEBOgAAIABBf2ohAAwACwtBAC0AgIiAgABB5ABHQQAsAM+IgIAAagsLCAEBBWRhdGEA",
    above:
      "AGFzbQEAAAABCQJgAABgAX8BfwIRAQNlbnYGbWVtb3J5AgMQgCADAwIAAQQFAXABAQEGDgJ/AUGAgMAAC38BQQALBwgBBGZpbGwAAQgBAAwBAQq0AQJaAAJAAkACQEH8/ztBAEEB/kgCAA4CAAECC0GACEEAQQX8CAAAQZAIQQBB7Pc7/AsAQfz/O0EC/hcCAEH8/ztBf/4AAgAaDAELQfz/O0EBQn/+AQIAGgv8CQALVwEBfyOAgICAACIBGiABIABBD2pBcHFrIgEaIAFBf2ohAQJAA0AgAEUNASABIABqQQE6AAAgAEF/aiEADAALC0EALQCAiICAAEHkAEdBACwA+/+7gABqCwsIAQEFZGF0YQA=",
  },
} as const

const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
const MEMORY_SECTION = [0x05, 0x03, 0x01, 0x00, 0x20]
/** A stack pointer that starts at 1 MiB. */
const GLOBAL_SECTION = [0x06, 0x09, 0x01, 0x7f, 0x01, 0x41, 0x80, 0x80, 0xc0, 0x00, 0x0b]
const MEMORY_EXPORT = [0x07, 0x0a, 0x01, 0x06].concat(
  Array.from(new TextEncoder().encode("memory")),
  [0x02, 0x00],
)
const MEMORY_PAGES = 32
const MEMORY_LIMIT_PAGES = 4096
const LINKER_DEFAULT_BYTES = 65_536

const linked = (base64: string) => new Uint8Array(Buffer.from(base64, "base64"))
const verify = (bytes: Uint8Array<ArrayBuffer>) =>
  verifyProgramStack(FAMILY.AWK, new WebAssembly.Module(bytes), bytes, "awk.wasm")

/** Writes a frame of so many bytes and answers whether that changed the program's own data. */
function overwritesData(bytes: Uint8Array<ArrayBuffer>, frameBytes: number): boolean {
  const memory = new WebAssembly.Memory({
    initial: MEMORY_PAGES,
    maximum: MEMORY_LIMIT_PAGES,
    shared: true,
  })
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { memory } })
  const fill = instance.exports["fill"] as (bytes: number) => number
  return fill(frameBytes) !== 0
}

describe.each(Object.entries(LINKED_STACKS))("the stack of a linked program, %s", (_, programs) => {
  test("accepts 1 MiB at the start of memory", () => {
    expect(() => verify(linked(programs.first))).not.toThrow()
  })

  test("accepts a larger stack that isn't a whole number of pages", () => {
    expect(() => verify(linked(programs.larger))).not.toThrow()
  })

  test("refuses the linker's own 64 KiB", () => {
    expect(() => verify(linked(programs.small))).toThrow(
      "awk.wasm: the stack has 65536 bytes, fewer than 1048576",
    )
  })

  test.each(["after", "above"] as const)("refuses a stack that lies %s the data", (layout) => {
    expect(() => verify(linked(programs[layout]))).toThrow(
      "awk.wasm: data at 1024 lie below the stack",
    )
  })

  test("an overflow stops a program only when its stack comes first", () => {
    expect(overwritesData(linked(programs.first), LINKER_DEFAULT_BYTES)).toBe(false)
    expect(() => overwritesData(linked(programs.first), PROGRAM_STACK_BYTES + 1)).toThrow(
      WebAssembly.RuntimeError,
    )
    expect(overwritesData(linked(programs.above), LINKER_DEFAULT_BYTES + 1024)).toBe(true)
  })
})

describe("a program that doesn't show its stack", () => {
  test("is refused without data", () => {
    const bytes = new Uint8Array(WASM_HEADER.concat(MEMORY_SECTION, GLOBAL_SECTION, MEMORY_EXPORT))
    expect(() => verify(bytes)).toThrow("awk.wasm: the program has no data that show")
  })

  test("is refused without a stack pointer", () => {
    const bytes = new Uint8Array(WASM_HEADER.concat(MEMORY_SECTION))
    expect(() => verify(bytes)).toThrow("awk.wasm: the first global is not a stack pointer")
  })
})

test("only Go skips the wasm-ld stack check", () => {
  const bytes = linked(LINKED_STACKS.plain.small)
  const module = new WebAssembly.Module(bytes)
  expect(() => verifyProgramStack(FAMILY.AWK, module, bytes, "awk.wasm")).toThrow(/65536 bytes/)
  expect(systemLibrary(FAMILY.XAN)).toBe(LINKED_LIBRARY.WASI_LIBC)
  expect(() => verifyProgramStack(FAMILY.XAN, module, bytes, "xan.wasm")).toThrow(/65536 bytes/)
  expect(() => verifyProgramStack(FAMILY.YQ, module, bytes, "yq.wasm")).not.toThrow()
})
