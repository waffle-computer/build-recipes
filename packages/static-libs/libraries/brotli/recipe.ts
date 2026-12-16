import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/** Upstream CTest inputs: the round-trip sources and the compatibility streams in tests/testdata. */
const TEST_DATA = {
  "encode.c": "c/enc/encode.c",
  "dictionary.h": "c/common/dictionary.h",
  "decode.c": "c/dec/decode.c",
  empty: "tests/testdata/empty",
  "empty.compressed": "tests/testdata/empty.compressed",
  ukkonooa: "tests/testdata/ukkonooa",
  "ukkonooa.compressed": "tests/testdata/ukkonooa.compressed",
}

export default {
  // Brotli detects Emscripten by linking a program that only has `main` under __EMSCRIPTEN__;
  // WASI links a main-less program, so the probe passes and install rules vanish. Pin the answer.
  cmakeOptions: () => ["-DBROTLI_DISABLE_TESTS=ON", "-DBROTLI_EMSCRIPTEN=OFF"],
  // Install also copies the CLI and the SHARED targets, which the driver builds as static.
  libraryTargets: [
    "brotlicommon-static",
    "brotlidec-static",
    "brotlienc-static",
    "brotlicommon",
    "brotlidec",
    "brotlienc",
    "brotli",
  ],
  outputs: [
    "lib/libbrotlicommon-static.a",
    "lib/libbrotlidec-static.a",
    "lib/libbrotlienc-static.a",
    "include/brotli/decode.h",
    "include/brotli/encode.h",
    "lib/pkgconfig/libbrotlidec.pc",
  ],
  testPrograms: { brotli: { target: "brotli", output: "brotli.wasm" } },
  testData: TEST_DATA,
} satisfies StaticLibraryRecipe
