import { WASI_EMULATION, type StaticLibraryRecipe } from "../../scripts/recipe.ts"

/** Upstream unit tests registered with CTest when LIBDEFLATE_BUILD_TESTS is on. */
const UNIT_TESTS = [
  "test_checksums",
  "test_custom_malloc",
  "test_incomplete_codes",
  "test_invalid_streams",
  "test_litrunlen_overflow",
  "test_overread",
  "test_slow_decompression",
  "test_trailing_bytes",
]

export default {
  cmakeOptions: () => [
    "-DLIBDEFLATE_BUILD_STATIC_LIB=ON",
    "-DLIBDEFLATE_BUILD_SHARED_LIB=OFF",
    // Its install rule hard-links libdeflate-gunzip via CMAKE_EXECUTABLE_SUFFIX, which the Waffle
    // toolchain leaves empty (it sets the per-language .wasm suffix only).
    "-DLIBDEFLATE_BUILD_GZIP=OFF",
    "-DLIBDEFLATE_BUILD_TESTS=ON",
  ],
  libraryTargets: ["libdeflate_static"],
  // The test utilities allocate guarded buffers with anonymous mmap.
  testWasiEmulations: [WASI_EMULATION.MMAN],
  outputs: [
    "lib/libdeflate.a",
    "include/libdeflate.h",
    "lib/cmake/libdeflate/libdeflate-config.cmake",
  ],
  testPrograms: Object.fromEntries(
    UNIT_TESTS.map((name) => [name, { target: name, output: `programs/${name}.wasm` }]),
  ),
} satisfies StaticLibraryRecipe
