import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"

const NINJA_OUTPUT_MAX_BYTES = 256 * 1024 * 1024
/** CMake lists the templates it configured as inputs of the build file itself. */
const BUILD_FILE = "build.ninja"

/** Absolute paths a finished Ninja build read. */
export interface NinjaSources {
  /** Every file a compiler opened, from the depfiles. */
  readonly compiled: readonly string[]
  /** Everything else in the graph: generator inputs, configured templates, objects and scripts. */
  readonly inputs: readonly string[]
}

/** Files a finished Ninja build read to make `outputs`. */
export function ninjaBuildSources(
  ninja: string,
  buildDir: string,
  outputs: readonly string[],
): NinjaSources {
  const query = (tool: readonly string[]): string[] =>
    execFileSync(ninja, ["-C", buildDir, "-t"].concat(tool), {
      encoding: "utf8",
      maxBuffer: NINJA_OUTPUT_MAX_BYTES,
    }).split("\n")
  const graph = new Set(query(["inputs"].concat(outputs)).filter((line) => line.length > 0))
  const compiled = new Set<string>()
  let recorded = false
  for (const line of query(["deps"])) {
    // `object.o: #deps 12, ...` opens a block of indented paths.
    if (!line.startsWith(" ")) recorded = graph.has(line.slice(0, Math.max(0, line.indexOf(": #"))))
    else if (recorded) compiled.add(line.trim())
  }
  assert.ok(compiled.size > 0, `Ninja recorded no compiled files for ${outputs.join(", ")}`)
  const configured = query(["inputs", BUILD_FILE]).filter((line) => line.length > 0)
  const absolute = (path: string) => resolve(buildDir, path)
  return {
    compiled: Array.from(compiled, absolute),
    inputs: Array.from(new Set(Array.from(graph).concat(configured)), absolute),
  }
}
