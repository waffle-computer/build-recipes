import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { BLENDER_PROGRAM } from "./options.ts"

const CTEST_FILE = "CTestTestfile.cmake"
/** CMake writes one `add_test([=[name]=] "command" "argument"...)` per line. */
const ADD_TEST = /^add_test\(\[=\[(.+?)\]=\] (.*)\)$/gm
const QUOTED_ARGUMENT = /"((?:[^"\\]|\\.)*)"/g
const ESCAPED_CHARACTER = /\\(.)/g

/** One test of Blender's own CTest list: the arguments it starts Blender with. */
export interface RegisteredTest {
  readonly name: string
  readonly args: readonly string[]
}

export function parseRegisteredTests(cmake: string): readonly RegisteredTest[] {
  return Array.from(cmake.matchAll(ADD_TEST), ([, name, command]) => {
    const words = Array.from(command!.matchAll(QUOTED_ARGUMENT), ([, word]) =>
      word!.replace(ESCAPED_CHARACTER, "$1"),
    )
    assert.equal(words[0], BLENDER_PROGRAM, `${name} starts another program`)
    return { name: name!, args: words.slice(1) }
  })
}

/** Every test the configured build tree registers. CTest itself hides commands it cannot find. */
export function registeredTests(build: string): readonly RegisteredTest[] {
  const files = readdirSync(build, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && basename(entry.name) === CTEST_FILE)
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted()
  return files.flatMap((file) => parseRegisteredTests(readFileSync(file, "utf8")))
}
