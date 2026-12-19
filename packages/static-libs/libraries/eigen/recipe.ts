import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/**
 * Upstream test programs that run on the runtime. Eigen is header-only, so each one compiles the
 * decompositions it checks; jacobisvd and eigensolver_selfadjoint are left to the consumer because
 * a single translation unit of either needs 6-12 GB of compiler memory unsplit.
 */
export const EIGEN_TESTS = ["lu", "cholesky", "qr", "sparselu", "geo_quaternion"]

/**
 * Header-only. BUILD_TESTING configures upstream's test tree so the listed programs can be built;
 * EIGEN_SPLIT_LARGE_TESTS=OFF keeps each one a single executable instead of one per subtest.
 */
export default {
  cmakeOptions: () => [
    "-DBUILD_TESTING=ON",
    "-DEIGEN_BUILD_TESTING=ON",
    "-DEIGEN_SPLIT_LARGE_TESTS=OFF",
    "-DEIGEN_BUILD_BLAS=OFF",
    "-DEIGEN_BUILD_LAPACK=OFF",
    "-DEIGEN_BUILD_DOC=OFF",
    "-DEIGEN_BUILD_DEMOS=OFF",
    "-DEIGEN_BUILD_PKGCONFIG=ON",
    "-DEIGEN_BUILD_CMAKE_PACKAGE=ON",
  ],
  libraryTargets: [],
  outputs: [
    "include/eigen3/Eigen/Dense",
    "include/eigen3/Eigen/Sparse",
    "include/eigen3/Eigen/Version",
    "share/eigen3/cmake/Eigen3Config.cmake",
    "share/pkgconfig/eigen3.pc",
  ],
  testPrograms: Object.fromEntries(
    EIGEN_TESTS.map((name) => [name, { target: name, output: `test/${name}.wasm` }]),
  ),
  consumer: true,
} satisfies StaticLibraryRecipe
