import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"
import { LARGE_TEST_MEMORY } from "../../scripts/test-memory.ts"

/** The C and C++ builds of the upstream unit-test runner, as upstream registers them with CTest. */
export const EXPAT_TESTS = ["runtests", "runtests_cxx"]

export default {
  cmakeSourceDir: "expat",
  cmakeOptions: () => [
    "-DEXPAT_SHARED_LIBS=OFF",
    "-DEXPAT_BUILD_TESTS=ON",
    "-DEXPAT_BUILD_TOOLS=OFF",
    "-DEXPAT_BUILD_EXAMPLES=OFF",
    "-DEXPAT_BUILD_DOCS=OFF",
    "-DEXPAT_BUILD_FUZZERS=OFF",
    "-DEXPAT_BUILD_PKGCONFIG=ON",
    // Hash salts come from /dev/urandom. Expat only defaults this on when CMake sets UNIX, which
    // its WASI platform does not; wasi-libc declares neither getrandom nor arc4random_buf.
    "-DEXPAT_DEV_URANDOM=ON",
  ],
  libraryTargets: ["expat"],
  outputs: [
    "lib/libexpat.a",
    "include/expat.h",
    "include/expat_external.h",
    "lib/cmake/expat-2.7.5/expat-config.cmake",
    "lib/pkgconfig/expat.pc",
  ],
  /** test_buffer_can_grow_to_max asks XML_GetBuffer for a 1 GiB buffer. */
  testMemory: LARGE_TEST_MEMORY,
  testPrograms: Object.fromEntries(
    EXPAT_TESTS.map((name) => [name, { target: name, output: `tests/${name}.wasm` }]),
  ),
} satisfies StaticLibraryRecipe
