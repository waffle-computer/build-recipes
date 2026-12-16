import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

export default {
  cmakeOptions: (context) => [
    "-DZLIB_BUILD_SHARED=OFF",
    "-DZLIB_BUILD_STATIC=ON",
    `-DZLIB_BUILD_TESTING=${context.native ? "OFF" : "ON"}`,
  ],
  libraryTargets: ["zlibstatic"],
  outputs: ["lib/libz.a", "include/zlib.h", "include/zconf.h", "lib/cmake/zlib/ZLIBConfig.cmake"],
  testPrograms: {
    example: { target: "zlib_examplestatic", output: "test/zlib_examplestatic.wasm" },
    minigzip: { target: "minigzipstatic", output: "test/minigzipstatic.wasm" },
  },
} satisfies StaticLibraryRecipe
