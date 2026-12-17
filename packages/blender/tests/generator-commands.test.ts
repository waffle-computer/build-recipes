import assert from "node:assert/strict"
import { describe, test } from "bun:test"
import { assertGeneratorsEmulated, generatorCommands } from "../scripts/generator-commands.ts"

const EMULATOR = ["/usr/bin/node", "/sdk/wasi-command.mjs", "--dir", "/work=/work", "--"] as const

function ninjaFile(commands: readonly string[]): string {
  const link = [
    "build bin/datatoc.wasm: CXX_EXECUTABLE_LINKER__datatoc_Release a.obj",
    "build bin/blender.wasm: CXX_EXECUTABLE_LINKER__blender_Release b.obj",
  ]
  const custom = commands.flatMap((command, index) => [
    `build out-${index}.c: CUSTOM_COMMAND in-${index}`,
    `  COMMAND = ${command}`,
  ])
  return link.concat(custom, "").join("\n")
}

describe("generator command gate", () => {
  test("accepts generators the emulator starts, also behind other steps", () => {
    const emulated = `${EMULATOR.join(" ")} /work/build/bin/datatoc.wasm in.glsl out.c`
    const file = ninjaFile([`cd /work/build && cmake -E env A=B ${emulated}`, "wayland-scanner x"])
    assert.deepEqual(assertGeneratorsEmulated(file, EMULATOR), ["datatoc.wasm"])
  })

  test("rejects a generator started directly", () => {
    const file = ninjaFile(["cd /work/build && /work/build/bin/datatoc.wasm in.glsl out.c"])
    assert.throws(() => assertGeneratorsEmulated(file, EMULATOR), /CROSSCOMPILING_EMULATOR/)
  })

  test("rejects an emulator placed after the program", () => {
    const file = ninjaFile([`/work/build/bin/datatoc.wasm ${EMULATOR.join(" ")} in.glsl out.c`])
    assert.throws(() => assertGeneratorsEmulated(file, EMULATOR), /CROSSCOMPILING_EMULATOR/)
  })

  test("ignores Wasm files that this build does not link", () => {
    assert.deepEqual(generatorCommands(ninjaFile(["cp data.wasm out.wasm"]), EMULATOR), [])
  })
})
