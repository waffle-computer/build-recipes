import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/**
 * Upstream's `check` program runs every test case and reads its fixtures from `tests/data`
 * relative to the working directory. patches/test-no-host-run.patch drops the post-build step
 * that ran it on the build machine.
 */
export const TEST_DATA_DIRECTORY = "tests/data"

export default {
  cmakeOptions: () => ["-DBUILD_TESTS=ON"],
  libraryTargets: ["pugixml"],
  outputs: [
    "lib/libpugixml.a",
    "include/pugixml.hpp",
    "include/pugiconfig.hpp",
    "lib/cmake/pugixml/pugixml-config.cmake",
    "lib/pkgconfig/pugixml.pc",
  ],
  testPrograms: { check: { target: "check", output: "check.wasm" } },
  testData: { [TEST_DATA_DIRECTORY]: TEST_DATA_DIRECTORY },
} satisfies StaticLibraryRecipe
