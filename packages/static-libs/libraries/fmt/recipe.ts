import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/** The googletest programs upstream registers with CTest (test/CMakeLists.txt). */
export const FMT_TESTS = [
  "args-test",
  "base-test",
  "assert-test",
  "chrono-test",
  "color-test",
  "gtest-extra-test",
  "format-test",
  "format-impl-test",
  "ostream-test",
  "compile-test",
  "compile-fp-test",
  "printf-test",
  "ranges-test",
  "no-builtin-types-test",
  "scan-test",
  "std-test",
  "unicode-test",
  "xchar-test",
  "enforce-checks-test",
  "posix-mock-test",
  "os-test",
]

export default {
  cmakeOptions: () => ["-DFMT_TEST=ON", "-DFMT_DOC=OFF", "-DFMT_INSTALL=ON"],
  libraryTargets: ["fmt"],
  outputs: [
    "lib/libfmt.a",
    "include/fmt/format.h",
    "lib/cmake/fmt/fmt-config.cmake",
    "lib/pkgconfig/fmt.pc",
  ],
  testPrograms: Object.fromEntries(
    FMT_TESTS.map((name) => [name, { target: name, output: `bin/${name}.wasm` }]),
  ),
} satisfies StaticLibraryRecipe
