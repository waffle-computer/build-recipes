import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/**
 * Upstream CTest programs, linked against png_static by patches/test-library.patch. pngstest is
 * left out: it calls tmpfile(), which the Waffle wasi-libc does not provide yet.
 */
const TEST_PROGRAMS = ["pngtest", "pnggetset", "pngvalid", "pngunknown", "pngimage"]

export default {
  cmakeOptions: () => [
    "-DPNG_SHARED=OFF",
    "-DPNG_STATIC=ON",
    "-DPNG_FRAMEWORK=OFF",
    "-DPNG_TESTS=ON",
    "-DPNG_TOOLS=OFF",
    "-DPNG_HARDWARE_OPTIMIZATIONS=OFF",
  ],
  libraryTargets: ["png_static"],
  outputs: [
    // CMake leaves UNIX unset for WASI, so libpng picks its Windows-style archive name
    // (liblibpng16_static.a); the installed libpng.a link is the stable name.
    "lib/libpng.a",
    "include/png.h",
    "include/pngconf.h",
    "include/pnglibconf.h",
    "lib/cmake/PNG/PNGConfig.cmake",
  ],
  testPrograms: Object.fromEntries(
    TEST_PROGRAMS.map((name) => [name, { target: name, output: `${name}.wasm` }]),
  ),
  testData: {
    "pngtest.png": "pngtest.png",
    testpngs: "contrib/testpngs",
    pngsuite: "contrib/pngsuite",
  },
} satisfies StaticLibraryRecipe
