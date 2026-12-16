import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/**
 * pystring 1.1.3 ships only a libtool Makefile. patches/cmake-build.patch adds the CMake build
 * Blender and OpenColorIO use (pystring.h installed at the include root, as OpenColorIO's
 * `#include <pystring.h>` expects) and the upstream unit test from the Makefile's `test` rule.
 */
export default {
  cmakeOptions: () => [],
  libraryTargets: ["pystring"],
  outputs: ["lib/libpystring.a", "include/pystring.h"],
  testPrograms: { pystring_test: { target: "pystring_test", output: "pystring_test.wasm" } },
} satisfies StaticLibraryRecipe
