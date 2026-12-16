import { STATIC_LIBRARY } from "../../../../tools/static-libraries.ts"
import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/**
 * Blender's FreeType configuration (build_files/build_environment/cmake/freetype.cmake): zlib for
 * gzip-compressed fonts and Brotli for WOFF2, both from the store and both required, so the
 * bundled zlib copy is never compiled; bzip2, PNG and HarfBuzz off. Upstream's tests build only
 * with Meson and download their fonts, so the consumer project stands in for them.
 */
export default {
  cmakeOptions: (context) => {
    const brotli = `${context.prefix(STATIC_LIBRARY.BROTLI)}/lib`
    return [
      "-DFT_REQUIRE_ZLIB=ON",
      "-DFT_REQUIRE_BROTLI=ON",
      "-DFT_DISABLE_BZIP2=ON",
      "-DFT_DISABLE_PNG=ON",
      "-DFT_DISABLE_HARFBUZZ=ON",
      // Brotli's pkg-config file names only libbrotlidec; a static link needs libbrotlicommon
      // too, so the exported link interface lists both archives.
      `-DBROTLIDEC_LIBRARIES=${brotli}/libbrotlidec-static.a;${brotli}/libbrotlicommon-static.a`,
    ]
  },
  libraryTargets: ["freetype"],
  outputs: [
    "lib/libfreetype.a",
    "include/freetype2/ft2build.h",
    "include/freetype2/freetype/freetype.h",
    "lib/cmake/freetype/freetype-config.cmake",
    "lib/pkgconfig/freetype2.pc",
  ],
  consumer: true,
} satisfies StaticLibraryRecipe
