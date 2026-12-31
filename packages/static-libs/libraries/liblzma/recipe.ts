import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

export default {
  cmakeOptions: () => [
    "-DBUILD_SHARED_LIBS=OFF",
    "-DXZ_THREADS=no",
    "-DXZ_NLS=OFF",
    "-DXZ_DOC=OFF",
    "-DXZ_TOOL_XZ=OFF",
    "-DXZ_TOOL_XZDEC=ON",
    "-DXZ_TOOL_LZMADEC=OFF",
    "-DXZ_TOOL_LZMAINFO=OFF",
  ],
  libraryTargets: ["liblzma"],
  outputs: ["lib/liblzma.a", "include/lzma.h", "include/lzma/version.h"],
  testPrograms: { xzdec: { target: "xzdec", output: "xzdec.wasm" } },
  testData: { files: "tests/files" },
} satisfies StaticLibraryRecipe
