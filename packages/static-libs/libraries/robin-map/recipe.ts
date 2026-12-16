import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/**
 * Header-only: there is nothing to compile, and the upstream tests need Boost.Test, which is not
 * pinned here. The consumer project links `tsl::robin_map` through the installed CMake config and
 * checks the containers against the standard library.
 */
export default {
  cmakeOptions: () => [],
  libraryTargets: [],
  outputs: [
    "include/tsl/robin_map.h",
    "include/tsl/robin_set.h",
    "share/cmake/tsl-robin-map/tsl-robin-mapConfig.cmake",
  ],
  consumer: true,
} satisfies StaticLibraryRecipe
