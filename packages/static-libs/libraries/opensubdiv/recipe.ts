import { WASI_EMULATION, type StaticLibraryRecipe } from "../../scripts/recipe.ts"
import { LARGE_TEST_MEMORY } from "../../scripts/test-memory.ts"

/**
 * `bfr_evaluate` invocations upstream registers with CTest (regression/bfr_evaluate): limit
 * positions with first derivatives, then face-varying UVs with two interpolation modes.
 */
export const BFR_EVALUATE_RUNS: readonly (readonly string[])[] = [
  ["-all", "-silent", "-l", "3", "-pass", "2", "-d1"],
  ["-all", "-silent", "-l", "3", "-pass", "0", "-skippos", "-uv", "-uvint", "1"],
  ["-all", "-silent", "-l", "3", "-pass", "0", "-skippos", "-uv", "-uvint", "5"],
]

/**
 * The CPU library with the TBB backend (Osd::TbbEvaluator), and a GPU library that holds only the
 * GLSL patch shader source (Osd::GLSLPatchShaderSource): text an application compiles with its own
 * OpenGL context, so it needs no GL headers or loader. No Ptex, examples or docs.
 */
export default {
  cmakeOptions: () => [
    "-DNO_LIB=OFF",
    "-DNO_TBB=OFF",
    "-DNO_OMP=ON",
    "-DNO_CUDA=ON",
    "-DNO_OPENCL=ON",
    "-DNO_CLEW=ON",
    "-DNO_OPENGL=ON",
    "-DNO_METAL=ON",
    "-DNO_DX=ON",
    "-DNO_GLEW=ON",
    "-DNO_GLFW=ON",
    "-DNO_GLFW_X11=ON",
    "-DNO_PTEX=ON",
    "-DNO_EXAMPLES=ON",
    "-DNO_TUTORIALS=ON",
    "-DNO_DOC=ON",
    "-DNO_TESTS=OFF",
    "-DNO_GLTESTS=ON",
    "-DOSD_PATCH_SHADER_SOURCE_GLSL=ON",
    "-DNO_REGRESSION=OFF",
  ],
  libraryTargets: ["osd_static_cpu", "osd_static_gpu"],
  // far_perf times itself with getrusage.
  testWasiEmulations: [WASI_EMULATION.PROCESS_CLOCKS],
  /** far_regression keeps every shape's Hbr mesh and refiner: 1.15 GB natively by the last one. */
  testMemory: LARGE_TEST_MEMORY,
  outputs: [
    "lib/libosdCPU.a",
    "lib/libosdGPU.a",
    "include/opensubdiv/far/topologyRefiner.h",
    "include/opensubdiv/osd/glslPatchShaderSource.h",
    "include/opensubdiv/osd/tbbEvaluator.h",
    "include/opensubdiv/version.h",
    "lib/cmake/OpenSubdiv/OpenSubdivConfig.cmake",
  ],
  // Every regression program has an install rule, so all of them are built; far_perf (a
  // benchmark) and the Hbr baseline tools are not run.
  testPrograms: {
    far_regression: { target: "far_regression", output: "bin/far_regression.wasm" },
    bfr_evaluate: { target: "bfr_evaluate", output: "bin/bfr_evaluate.wasm" },
    far_perf: { target: "far_perf", output: "bin/far_perf.wasm" },
    hbr_regression: { target: "hbr_regression", output: "bin/hbr_regression.wasm" },
    hbr_baseline: { target: "hbr_baseline", output: "bin/hbr_baseline.wasm" },
  },
  consumer: true,
} satisfies StaticLibraryRecipe
