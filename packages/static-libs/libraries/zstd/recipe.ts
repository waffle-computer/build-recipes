import { WASI_EMULATION, type StaticLibraryRecipe } from "../../scripts/recipe.ts"
import { LARGE_TEST_MEMORY } from "../../scripts/test-memory.ts"

export default {
  cmakeSourceDir: "build/cmake",
  cmakeOptions: (context) => [
    "-DZSTD_BUILD_SHARED=OFF",
    "-DZSTD_BUILD_STATIC=ON",
    "-DZSTD_BUILD_PROGRAMS=ON",
    "-DZSTD_BUILD_TESTS=ON",
    `-DZSTD_MULTITHREAD_SUPPORT=${context.threaded ? "ON" : "OFF"}`,
  ],
  libraryTargets: ["libzstd_static"],
  wasiEmulations: [WASI_EMULATION.PROCESS_CLOCKS],
  outputs: [
    "lib/libzstd.a",
    "include/zstd.h",
    "include/zdict.h",
    "lib/cmake/zstd/zstdConfig.cmake",
  ],
  /** The `fuzzer` and `zstreamtest` unit-test phases fail to allocate in the default test memory. */
  testMemory: LARGE_TEST_MEMORY,
  testPrograms: {
    fuzzer: { target: "fuzzer", output: "tests/fuzzer.wasm" },
    zstreamtest: { target: "zstreamtest", output: "tests/zstreamtest.wasm" },
    zstd: { target: "zstd", output: "programs/zstd.wasm" },
  },
} satisfies StaticLibraryRecipe
