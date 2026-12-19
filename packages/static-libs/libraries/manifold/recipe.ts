import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

export default {
  cmakeOptions: () => [
    "-DMANIFOLD_PAR=ON",
    "-DMANIFOLD_USE_BUILTIN_TBB=OFF",
    "-DMANIFOLD_DOWNLOADS=OFF",
    "-DMANIFOLD_CROSS_SECTION=OFF",
    "-DMANIFOLD_NO_IOSTREAM=ON",
    "-DMANIFOLD_CBIND=OFF",
    "-DMANIFOLD_JSBIND=OFF",
    "-DMANIFOLD_PYBIND=OFF",
    "-DMANIFOLD_DEBUG=OFF",
    "-DTRACY_ENABLE=OFF",
    "-DASSIMP_ENABLE=OFF",
    // manifold_test needs a separate GoogleTest installation or a configure-time download.
    "-DMANIFOLD_TEST=OFF",
  ],
  libraryTargets: ["manifold"],
  outputs: [
    "lib/libmanifold.a",
    "include/manifold/manifold.h",
    "include/manifold/mesh.h",
    "include/manifold/version.h",
    "lib/cmake/manifold/manifoldConfig.cmake",
    "lib/cmake/manifold/manifoldConfigVersion.cmake",
    "lib/cmake/manifold/manifoldTargets.cmake",
  ],
  consumer: true,
} satisfies StaticLibraryRecipe
