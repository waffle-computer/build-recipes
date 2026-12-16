import { WASI_EMULATION, type StaticLibraryRecipe } from "../../scripts/recipe.ts"

/** The ImathTest cases upstream registers with CTest, one process each. */
export const IMATH_TESTS = [
  "testToFloat",
  "testSize",
  "testArithmetic",
  "testNormalizedConversionError",
  "testDenormalizedConversionError",
  "testRoundingError",
  "testBitPatterns",
  "testClassification",
  "testLimits",
  "testHalfLimits",
  "testFunction",
  "testVec",
  "testColor",
  "testShear",
  "testMatrix",
  "testMiscMatrixAlgo",
  "testRoots",
  "testFun",
  "testInvert",
  "testInterval",
  "testFrustum",
  "testRandom",
  "testExtractEuler",
  "testExtractSHRT",
  "testQuat",
  "testQuatSetRotation",
  "testQuatSlerp",
  "testLineAlgo",
  "testBoxAlgo",
  "testBox",
  "testProcrustes",
  "testTinySVD",
  "testJacobiEigenSolver",
  "testFrustumTest",
  "testInterop",
  "testNoInterop",
]

export default {
  cmakeOptions: () => ["-DBUILD_TESTING=ON", "-DPYTHON=OFF", "-DPYBIND11=OFF"],
  libraryTargets: ["Imath"],
  // testJacobiEigenSolver times itself with clock().
  testWasiEmulations: [WASI_EMULATION.PROCESS_CLOCKS],
  outputs: [
    "lib/libImath-3_2.a",
    "include/Imath/half.h",
    "include/Imath/ImathVec.h",
    "include/Imath/ImathConfig.h",
    "lib/cmake/Imath/ImathConfig.cmake",
  ],
  testPrograms: {
    ImathTest: { target: "ImathTest", output: "bin/ImathTest.wasm" },
    ImathHalfCTest: { target: "ImathHalfCTest", output: "bin/ImathHalfCTest.wasm" },
  },
} satisfies StaticLibraryRecipe
