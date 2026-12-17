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

/** STATIC_LIBS_ONLY narrows to named libraries; CI's gates set it (scripts/test-static-libs.ts). */
function selectedLibraries(): readonly StaticLibrary[] {
  const only = process.env.STATIC_LIBS_ONLY
  if (only === undefined) return Object.values(STATIC_LIBRARY)
  const names = only.split(",")
  for (const name of names) assert.ok(isStaticLibrary(name), `Unknown static library: ${name}`)
  return names as StaticLibrary[]
}

async function loadTest(library: StaticLibrary): Promise<LibraryTest> {
  const url = pathToFileURL(resolve(staticLibsPackageRoot, "libraries", library, "test.ts"))
  return ((await import(url.href)) as { readonly default: LibraryTest }).default
}

for (const library of selectedLibraries()) describeLibrary(library, await loadTest(library))
