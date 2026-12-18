import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { hasCommentSyntax } from "./compiled-notices.ts"

const NINJA_OUTPUT_MAX_BYTES = 256 * 1024 * 1024
const BUILD_FILE = "build.ninja"
/** The rule that rebuilds the build file. Its inputs include the templates CMake configured. */
const REGENERATION_RULE = "RERUN_CMAKE"

/**
 * Absolute paths of the files a finished Ninja build read to make `outputs` and that can carry a
 * notice: every file a compiler opened, then the generator inputs and configured templates.
 */
export function ninjaBuildSources(
  ninja: string,
  buildDir: string,
  outputs: readonly string[],
): string[] {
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
  // A project that sets CMAKE_SUPPRESS_REGENERATION, as OpenSubdiv does, has no such rule.
  const regenerates = query(["targets", "rule", REGENERATION_RULE]).includes(BUILD_FILE)
  const configured = regenerates
    ? query(["inputs", BUILD_FILE]).filter((line) => line.length > 0)
    : []
  // The rest of the graph is objects, scripts and data, which have no comments to read.
  const inputs = Array.from(graph).concat(configured).filter(hasCommentSyntax)
  return Array.from(new Set(inputs.concat(Array.from(compiled))), (path) => resolve(buildDir, path))
}
