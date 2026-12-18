import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { statSync } from "node:fs"
import { resolve } from "node:path"
import { hasCommentSyntax, isNotice, readSourceText } from "./compiled-notices.ts"

const NINJA_OUTPUT_MAX_BYTES = 256 * 1024 * 1024
/** CMake lists the templates it configured as inputs of the build file itself. */
const BUILD_FILE = "build.ninja"
/** An input of `ninja -t query`, after the mark of an implicit or order-only one. */
const QUERIED_INPUT = /^ {4}(?:\|{1,2} )?(.+)$/
const QUERIED_OUTPUTS = "  outputs:"
/**
 * Build scripts, descriptions of how to link the result, and the changelog some builds read their
 * version from. None of their text ends up in the library.
 */
const BUILD_DESCRIPTION = new RegExp(
  [
    String.raw`(^|/)(CHANGES|configure\.ac|meson\.(build|options)|meson_options\.txt)$`,
    String.raw`(CMakeLists\.txt|\.cmake|\.pc|-config)(\.(cmake)?in|\.cmake\.in)?$`,
  ].join("|"),
)

export interface NinjaBuild {
  readonly ninja: string
  readonly buildDir: string
  readonly sourceDir: string
  /** The outputs or targets that make up the library. */
  readonly outputs: readonly string[]
}

type NinjaQuery = (tool: readonly string[]) => string[]

/** The files a compiler opened for each object. */
function recordedHeaders(query: NinjaQuery): ReadonlyMap<string, readonly string[]> {
  const headers = new Map<string, string[]>()
  let current: string[] = []
  for (const line of query(["deps"])) {
    if (line.startsWith(" ")) {
      current.push(line.trim())
      continue
    }
    // `object.o: #deps 12, ...` opens a block of indented paths.
    current = []
    headers.set(line.slice(0, Math.max(0, line.indexOf(": #"))), current)
  }
  return headers
}

/**
 * `-t inputs` leaves these out, since CMake also declares each one as a phony target. A project
 * that sets CMAKE_SUPPRESS_REGENERATION, as OpenSubdiv does, has no rule for the build file.
 */
function buildFileInputs(query: NinjaQuery): string[] {
  const regenerates = query(["targets", "all"]).some((line) => line.startsWith(`${BUILD_FILE}: `))
  if (!regenerates) return []
  const lines = query(["query", BUILD_FILE])
  return lines
    .slice(0, lines.indexOf(QUERIED_OUTPUTS))
    .flatMap((line) => QUERIED_INPUT.exec(line)?.[1] ?? [])
}

/** Fail on an upstream input that carries a notice in a file type whose comments are unknown. */
function assertReadable(sourceDir: string, inputs: readonly string[]): void {
  const unknown = inputs.filter(
    (path) =>
      path.startsWith(`${sourceDir}/`) &&
      !hasCommentSyntax(path) &&
      !BUILD_DESCRIPTION.test(path) &&
      statSync(path, { throwIfNoEntry: false })?.isFile() &&
      isNotice(readSourceText(path)),
  )
  assert.deepEqual(unknown, [], "No comment syntax is known for these build inputs with a notice")
}

/**
 * Absolute paths of the files a finished Ninja build read to make `outputs` and that can carry a
 * notice: every file a compiler opened, then the generator inputs and configured templates.
 */
export function ninjaBuildSources({ ninja, buildDir, sourceDir, outputs }: NinjaBuild): string[] {
  const query: NinjaQuery = (tool) =>
    execFileSync(ninja, ["-C", buildDir, "-t"].concat(tool), {
      encoding: "utf8",
      maxBuffer: NINJA_OUTPUT_MAX_BYTES,
    })
      .split("\n")
      .filter((line) => line.length > 0)
  const headers = recordedHeaders(query)
  const graph = new Set<string>()
  const compiled = new Set<string>()
  for (const output of outputs) {
    const inputs = query(["inputs", output])
    const opened = inputs.flatMap((input) => headers.get(input) ?? [])
    assert.ok(opened.length > 0, `Ninja recorded no compiled files for ${output}`)
    for (const path of inputs) graph.add(path)
    for (const path of opened) compiled.add(path)
  }
  const absolute = (path: string) => resolve(buildDir, path)
  const inputs = Array.from(graph).concat(buildFileInputs(query)).map(absolute)
  assertReadable(sourceDir, inputs)
  const readable = inputs.filter(hasCommentSyntax)
  return Array.from(new Set(readable.concat(Array.from(compiled, absolute))))
}
