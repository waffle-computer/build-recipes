import assert from "node:assert/strict"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  isStaticLibrary,
  STATIC_LIBRARY,
  type StaticLibrary,
} from "../../../tools/static-libraries.ts"
import type { LibraryTest } from "../scripts/recipe.ts"
import { staticLibsPackageRoot } from "../scripts/sources.ts"
import { describeLibrary } from "./library-tests.ts"
import { SHARDED_LIBRARY_TEST_FILES } from "./sharded-libraries.ts"

/**
 * STATIC_LIBS_ONLY narrows to named libraries; CI's gates set it (scripts/test-static-libs.ts).
 * Sharded libraries run through their own test files.
 */
function selectedLibraries(): readonly StaticLibrary[] {
  const only = process.env.STATIC_LIBS_ONLY
  if (only === undefined) {
    return Object.values(STATIC_LIBRARY).filter((name) => !SHARDED_LIBRARY_TEST_FILES[name])
  }
  return only.split(",").map((name) => {
    assert.ok(isStaticLibrary(name), `Unknown static library: ${name}`)
    const shards = SHARDED_LIBRARY_TEST_FILES[name]
    assert.ok(!shards, `${name} runs through ${shards?.join(", ")}`)
    return name
  })
}

async function loadTest(library: StaticLibrary): Promise<LibraryTest> {
  const url = pathToFileURL(resolve(staticLibsPackageRoot, "libraries", library, "test.ts"))
  return ((await import(url.href)) as { readonly default: LibraryTest }).default
}

for (const library of selectedLibraries()) describeLibrary(library, await loadTest(library))
