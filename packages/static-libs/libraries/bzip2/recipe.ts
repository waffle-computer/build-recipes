import { WASI_EMULATION, type StaticLibraryRecipe } from "../../scripts/recipe.ts"

const SAMPLES = ["sample1", "sample2", "sample3"]

/** bzip2 1.0.8 ships only a Makefile, so patches/cmake-build.patch adds its library and CLI. */
export default {
  cmakeOptions: () => [],
  libraryTargets: ["bz2"],
  outputs: ["lib/libbz2.a", "include/bzlib.h"],
  testPrograms: { bzip2: { target: "bzip2", output: "bzip2.wasm" } },
  /** The CLI calls times(). */
  testWasiEmulations: [WASI_EMULATION.PROCESS_CLOCKS],
  testData: Object.fromEntries(
    SAMPLES.flatMap((sample) =>
      [`${sample}.ref`, `${sample}.bz2`].map((file) => [file, file] as const),
    ),
  ),
} satisfies StaticLibraryRecipe
