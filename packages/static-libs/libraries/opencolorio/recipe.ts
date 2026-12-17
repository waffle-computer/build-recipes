import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/** Test-data directories staged beside the test programs, relative to the test directory. */
export const OCIO_TEST_DATA = {
  FILES: "testdata",
  SOURCE: "source",
} as const

/**
 * Blender's OpenColorIO configuration (build_files/build_environment/cmake/opencolorio.cmake)
 * without the Python bindings: every dependency comes from the store and none is ever fetched.
 * SIMD stays off because its kernels are SSE/AVX intrinsics with no WebAssembly path. The CPU
 * unit tests run on the runtime; the GPU tests need an OpenGL context and stay off.
 */
export default {
  cmakeOptions: (context) => [
    "-DOCIO_BUILD_APPS=OFF",
    "-DOCIO_BUILD_PYTHON=OFF",
    "-DOCIO_BUILD_NUKE=OFF",
    "-DOCIO_BUILD_OPENFX=OFF",
    "-DOCIO_BUILD_JAVA=OFF",
    "-DOCIO_BUILD_DOCS=OFF",
    "-DOCIO_BUILD_TESTS=ON",
    "-DOCIO_BUILD_GPU_TESTS=OFF",
    "-DOCIO_USE_SIMD=OFF",
    "-DOCIO_INSTALL_EXT_PACKAGES=NONE",
    // The unit tests compile in where they read their data; patches/test-paths.patch lets the
    // build point both at the copies staged in the guest test directory.
    `-DOCIO_UNIT_TEST_FILES_DIR=${context.testDirectory}/${OCIO_TEST_DATA.FILES}`,
    `-DOCIO_TEST_SOURCE_DIR=${context.testDirectory}/${OCIO_TEST_DATA.SOURCE}`,
  ],
  libraryTargets: ["OpenColorIO"],
  outputs: [
    "lib/libOpenColorIO.a",
    "include/OpenColorIO/OpenColorIO.h",
    "include/OpenColorIO/OpenColorABI.h",
    "lib/cmake/OpenColorIO/OpenColorIOConfig.cmake",
    "lib/pkgconfig/OpenColorIO.pc",
  ],
  testPrograms: {
    test_utils: { target: "test_utils_exec", output: "tests/utils/test_utils_exec.wasm" },
    test_cpu: { target: "test_cpu_exec", output: "tests/cpu/test_cpu_exec.wasm" },
  },
  testData: {
    [OCIO_TEST_DATA.FILES]: "tests/data/files",
    // Context_tests resolve search paths against these two source directories.
    [`${OCIO_TEST_DATA.SOURCE}/src/OpenColorIO`]: "src/OpenColorIO",
    [`${OCIO_TEST_DATA.SOURCE}/tests/gpu`]: "tests/gpu",
  },
  consumer: true,
} satisfies StaticLibraryRecipe
