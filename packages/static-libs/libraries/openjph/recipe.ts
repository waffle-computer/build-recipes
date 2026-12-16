import { WASI_EMULATION, type StaticLibraryRecipe } from "../../scripts/recipe.ts"

export default {
  cmakeOptions: () => [
    // The upstream test suite fetches googletest and a codestream corpus at configure time, which
    // the offline build cannot do; test.ts drives the upstream command-line codecs instead.
    "-DOJPH_BUILD_TESTS=OFF",
    "-DOJPH_BUILD_EXECUTABLES=ON",
    "-DOJPH_ENABLE_TIFF_SUPPORT=OFF",
    // OpenJPH's SIMD paths target x86 and NEON; wasm32 uses the portable code.
    "-DOJPH_DISABLE_SIMD=ON",
  ],
  libraryTargets: ["openjph"],
  // ojph_compress and ojph_expand time themselves with clock(); the library does not.
  testWasiEmulations: [WASI_EMULATION.PROCESS_CLOCKS],
  outputs: [
    "lib/libopenjph.a",
    "include/openjph/ojph_codestream.h",
    "include/openjph/ojph_version.h",
    "lib/cmake/openjph/openjph-config.cmake",
  ],
  testPrograms: {
    ojph_compress: { target: "ojph_compress", output: "src/apps/ojph_compress/ojph_compress.wasm" },
    ojph_expand: { target: "ojph_expand", output: "src/apps/ojph_expand/ojph_expand.wasm" },
  },
} satisfies StaticLibraryRecipe
