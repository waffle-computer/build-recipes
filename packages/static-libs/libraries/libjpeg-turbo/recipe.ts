import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

const TEST_PROGRAMS = ["cjpeg", "djpeg", "jpegtran", "tjunittest"]

export default {
  cmakeOptions: () => [
    "-DENABLE_SHARED=OFF",
    "-DENABLE_STATIC=ON",
    // libjpeg-turbo has no Wasm SIMD kernels; this selects the portable C code paths.
    "-DWITH_SIMD=OFF",
    "-DWITH_TURBOJPEG=ON",
    "-DWITH_JAVA=OFF",
  ],
  // The install rules also copy these programs, so they must be built (the driver drops bin/).
  libraryTargets: ["jpeg-static", "turbojpeg-static", "tjbench-static", "rdjpgcom", "wrjpgcom"],
  outputs: [
    "lib/libjpeg.a",
    "lib/libturbojpeg.a",
    "include/jpeglib.h",
    "include/jconfig.h",
    "include/turbojpeg.h",
    "lib/cmake/libjpeg-turbo/libjpeg-turboConfig.cmake",
  ],
  testPrograms: Object.fromEntries(
    TEST_PROGRAMS.map((name) => [
      name,
      { target: `${name}-static`, output: `${name}-static.wasm` },
    ]),
  ),
  testData: { testimages: "testimages" },
} satisfies StaticLibraryRecipe
