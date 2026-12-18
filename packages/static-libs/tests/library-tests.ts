import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { StaticLibrary } from "../../../tools/static-libraries.ts"
import type { LibraryTest } from "../scripts/recipe.ts"
import { staticLibsPackageRoot } from "../scripts/sources.ts"

/** Selects one part, counted from 1, of each library whose tests are split. */
export const LIBRARY_TEST_PART = "STATIC_LIBS_PART"

/** A library's `test.ts`: one test, or several parts that CI can run and retry separately. */
interface LibraryTestModule {
  readonly default: LibraryTest | readonly LibraryTest[]
}

export async function loadLibraryTests(library: StaticLibrary): Promise<readonly LibraryTest[]> {
  const url = pathToFileURL(resolve(staticLibsPackageRoot, "libraries", library, "test.ts"))
  const { default: tests } = (await import(url.href)) as LibraryTestModule
  return typeof tests === "function" ? [tests] : tests
}
