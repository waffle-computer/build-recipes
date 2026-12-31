import { WASI_EMULATION, type StaticLibraryRecipe } from "../../scripts/recipe.ts"
import { LARGE_TEST_MEMORY } from "../../scripts/test-memory.ts"

import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
import type { StaticLibraryTarget } from "../../../../tools/static-libraries.ts"

const cli = { target: "zstd", output: "programs/zstd.wasm" }

export default function recipe(target: StaticLibraryTarget): StaticLibraryRecipe {
  const threaded = target === WASI_THREADS_TARGET
  return {
    cmakeSourceDir: "build/cmake",
    cmakeOptions: (context) => [
      "-DZSTD_BUILD_SHARED=OFF",
      "-DZSTD_BUILD_STATIC=ON",
      "-DZSTD_BUILD_PROGRAMS=ON",
      `-DZSTD_BUILD_TESTS=${threaded ? "ON" : "OFF"}`,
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
    testMemory: threaded ? LARGE_TEST_MEMORY : undefined,
    testPrograms: threaded
      ? {
          fuzzer: { target: "fuzzer", output: "tests/fuzzer.wasm" },
          zstreamtest: { target: "zstreamtest", output: "tests/zstreamtest.wasm" },
          zstd: cli,
        }
      : { zstd: cli },
  }
}
