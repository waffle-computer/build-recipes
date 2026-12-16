import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/** Inputs of upstream's CTest CLI matrix (test/ and the unzip fuzzer seed corpus). */
const TEST_DATA = {
  "empty.txt": "test/empty.txt",
  "random.bin": "test/random.bin",
  "uniform.bin": "test/uniform.bin",
  "single.txt": "test/single.txt",
  "tiny.zip": "test/fuzz/unzip_fuzzer_seed_corpus/tiny.zip",
}

export default {
  // Deflate through the shared zlib only; no compat layer, third-party codecs, crypto or fetching.
  cmakeOptions: () => [
    "-DMZ_COMPAT=OFF",
    "-DMZ_ZLIB=ON",
    "-DMZ_BZIP2=OFF",
    "-DMZ_LZMA=OFF",
    "-DMZ_ZSTD=OFF",
    "-DMZ_LIBCOMP=OFF",
    "-DMZ_PKCRYPT=OFF",
    "-DMZ_WZAES=OFF",
    "-DMZ_OPENSSL=OFF",
    "-DMZ_LIBBSD=OFF",
    "-DMZ_ICONV=OFF",
    "-DMZ_FETCH_LIBS=OFF",
    "-DMZ_FORCE_FETCH_LIBS=OFF",
    "-DMZ_BUILD_TESTS=ON",
    "-DMZ_BUILD_UNIT_TESTS=OFF",
  ],
  // Install also copies the minizip and minigzip CLIs.
  libraryTargets: ["minizip-ng", "minizip_cli", "minigzip_cli"],
  outputs: [
    "lib/libminizip-ng.a",
    "include/minizip-ng/mz.h",
    "include/minizip-ng/mz_zip.h",
    "lib/cmake/minizip-ng/minizip-ng-config.cmake",
  ],
  testPrograms: {
    minizip: { target: "minizip_cli", output: "minizip.wasm" },
    minigzip: { target: "minigzip_cli", output: "minigzip.wasm" },
  },
  testData: TEST_DATA,
} satisfies StaticLibraryRecipe
