import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

export default {
  cmakeOptions: () => [
    "-DYAML_BUILD_SHARED_LIBS=OFF",
    "-DYAML_CPP_BUILD_TESTS=ON",
    "-DYAML_CPP_BUILD_TOOLS=OFF",
    "-DYAML_CPP_BUILD_CONTRIB=OFF",
    "-DYAML_CPP_FORMAT_SOURCE=OFF",
    // The bundled googletest is test-only; never install it beside the library.
    "-DINSTALL_GTEST=OFF",
    // googletest compiles its own libraries with GTEST_HAS_PTHREAD=1 when CMake finds pthreads,
    // but yaml-cpp's test sources do not inherit that define, and gtest-port.h does not detect
    // pthreads on WASI. The two halves then disagree on ThreadLocal's layout and every
    // InSequence expectation reads a garbage pointer. Building googletest without pthreads keeps
    // both halves on the single-threaded layout, as upstream's own detection would on WASI.
    "-Dgtest_disable_pthreads=ON",
  ],
  libraryTargets: ["yaml-cpp"],
  outputs: [
    "lib/libyaml-cpp.a",
    "include/yaml-cpp/yaml.h",
    "lib/cmake/yaml-cpp/yaml-cpp-config.cmake",
    "lib/pkgconfig/yaml-cpp.pc",
  ],
  testPrograms: {
    "yaml-cpp-tests": { target: "yaml-cpp-tests", output: "test/yaml-cpp-tests.wasm" },
  },
} satisfies StaticLibraryRecipe
