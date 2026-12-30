import assert from "node:assert/strict"

const REQUIRED_GENERATORS = ["datatoc.wasm", "makesdna.wasm", "makesrna.wasm", "shader_tool.wasm"]
const COMMAND_PREFIX = "  COMMAND = "
const EDGE_PREFIX = "build "
const LINK_RULE = /_EXECUTABLE_LINKER__/
const WASM_PROGRAM = /(?:^|\/)([\w.-]+\.wasm)$/

/** A build command that runs a program this build linked. */
export interface GeneratorCommand {
  readonly program: string
  readonly command: string
  /** True when the CMake cross-compiling emulator starts the program. */
  readonly emulated: boolean
}

/** Program names a `build.ninja` links, without their directories. */
function linkedPrograms(lines: readonly string[]): ReadonlySet<string> {
  const edges = lines.filter((line) => line.startsWith(EDGE_PREFIX) && LINK_RULE.test(line))
  const names = edges.map((line) => {
    const output = line.slice(EDGE_PREFIX.length).split(/[ :|]/, 1)[0] ?? ""
    return WASM_PROGRAM.exec(output)?.[1] ?? ""
  })
  return new Set(names.filter((name) => name.length > 0))
}

function programsStarted(
  command: string,
  linked: ReadonlySet<string>,
  emulator: readonly string[],
): readonly GeneratorCommand[] {
  return command.split(" && ").flatMap((step) => {
    const words = Array.from(
      step.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g),
      ([word, double, single]) => double ?? single ?? word,
    )
    const names = words.map((word) => WASM_PROGRAM.exec(word)?.[1] ?? "")
    const index = names.findIndex((name) => linked.has(name))
    const program = names[index]
    if (program === undefined) return []
    const start = index - emulator.length
    const emulated = start >= 0 && emulator.every((word, i) => words[start + i] === word)
    return [{ program, command: step, emulated }]
  })
}

/** Every command in a generated `build.ninja` that runs a program built by the same file. */
export function generatorCommands(
  ninja: string,
  emulator: readonly string[],
): readonly GeneratorCommand[] {
  const lines = ninja.split("\n")
  const linked = linkedPrograms(lines)
  return lines
    .filter((line) => line.startsWith(COMMAND_PREFIX))
    .flatMap((line) => programsStarted(line.slice(COMMAND_PREFIX.length), linked, emulator))
}

/**
 * The build host cannot execute a Wasm program directly, so a generator rule that lost its
 * emulator would fail hours into a build. Returns the programs the build runs, sorted.
 */
export function assertGeneratorsEmulated(
  ninja: string,
  emulator: readonly string[],
): readonly string[] {
  const commands = generatorCommands(ninja, emulator)
  const bare = commands.filter((command) => !command.emulated)
  assert.deepEqual(
    bare.map((command) => command.command),
    [],
    "These build rules run a Wasm program without CMAKE_CROSSCOMPILING_EMULATOR",
  )
  const programs = new Set(commands.map((command) => command.program))
  for (const name of REQUIRED_GENERATORS) {
    assert.ok(programs.has(name), `Missing emulated generator: ${name}`)
  }
  const names = Array.from(programs)
  names.sort()
  return names
}
