import assert from "node:assert/strict"
import { describe, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { configureBlenderTree } from "../scripts/configure.ts"
import { assertGeneratorsEmulated, generatorCommands } from "../scripts/generator-commands.ts"

const EMULATOR = ["/usr/bin/node", "/sdk/wasi-command.mjs", "--dir", "/work=/work", "--"] as const

function ninjaFile(commands: readonly string[]): string {
  const link = [
    "build bin/datatoc.wasm: CXX_EXECUTABLE_LINKER__datatoc_Release a.obj",
    "build bin/makesdna.wasm: CXX_EXECUTABLE_LINKER__makesdna_Release a.obj",
    "build bin/makesrna.wasm: CXX_EXECUTABLE_LINKER__makesrna_Release a.obj",
    "build bin/shader_tool.wasm: CXX_EXECUTABLE_LINKER__shader_tool_Release a.obj",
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
    const commands = ["makesdna", "makesrna", "shader_tool"].map(
      (name) => `${EMULATOR.join(" ")} "/work/build/bin/${name}.wasm"`,
    )
    const file = ninjaFile(
      commands.concat(`cd /work/build && cmake -E env A=B ${emulated}`, "wayland-scanner x"),
    )
    assert.deepEqual(assertGeneratorsEmulated(file, EMULATOR), [
      "datatoc.wasm",
      "makesdna.wasm",
      "makesrna.wasm",
      "shader_tool.wasm",
    ])
  })

  test("rejects empty and incomplete generator lists", () => {
    assert.throws(() => assertGeneratorsEmulated("", EMULATOR), /Missing emulated generator/)
    const file = ninjaFile([`${EMULATOR.join(" ")} bin/datatoc.wasm`])
    assert.throws(
      () => assertGeneratorsEmulated(file, EMULATOR),
      /Missing emulated generator: makesdna/,
    )
  })

  test("rejects a quoted generator without its emulator", () => {
    const file = ninjaFile(['cd /work/build && "/work/a b/bin/datatoc.wasm" in.glsl out.c'])
    assert.throws(() => assertGeneratorsEmulated(file, EMULATOR), /CROSSCOMPILING_EMULATOR/)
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

function solverPrefix(root: string, name: string) {
  const prefix = join(root, name)
  mkdirSync(join(prefix, "lib"), { recursive: true })
  for (const [pkg, lib] of [
    ["TBB", "tbb"],
    ["manifold", "manifold"],
  ] as const) {
    const archive = join(prefix, "lib", `lib${lib}.a`)
    execFileSync("ar", ["rcs", archive])
    const target = `${pkg}::${lib}`
    writeFileSync(
      join(prefix, `${pkg}Config.cmake`),
      `add_library(${target} STATIC IMPORTED)
set_target_properties(${target} PROPERTIES IMPORTED_LOCATION "${archive}")
`,
    )
  }
  return prefix
}

function discoverySource(root: string, name: string) {
  const source = join(root, name)
  mkdirSync(source)
  writeFileSync(join(source, "main.c"), "int main(void) { return 0; }\n")
  writeFileSync(
    join(source, "CMakeLists.txt"),
    `cmake_minimum_required(VERSION 3.24)
project(discovery C)
find_package(TBB CONFIG REQUIRED)
find_package(manifold CONFIG REQUIRED)
add_executable(blender main.c)
target_link_libraries(blender PRIVATE manifold::manifold TBB::tbb)
`,
  )
  return source
}

test("a warm configure links the selected solver archives and accepts a new source tree", () => {
  const root = mkdtempSync(join(tmpdir(), "blender-discovery-"))
  const build = join(root, "build")
  const configure = (source: string, prefix: string) => {
    const args = ["-S", source, "-B", build, `-DCMAKE_PREFIX_PATH=${prefix}`]
    configureBlenderTree("cmake", build, args, process.env)
    const links = execFileSync("cmake", ["--build", build, "--verbose"], {
      encoding: "utf8",
    })
    for (const archive of ["libtbb.a", "libmanifold.a"]) {
      const inputs = links
        .trim()
        .split(/\s+/)
        .filter((file) => file.endsWith(archive))
      assert.deepEqual(Array.from(new Set(inputs)), [join(prefix, "lib", archive)])
    }
  }
  try {
    const source = discoverySource(root, "first")
    const a = solverPrefix(root, "a")
    const b = solverPrefix(root, "b")
    configure(source, a)
    configure(source, b)
    configure(discoverySource(root, "second"), b)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 60_000)
