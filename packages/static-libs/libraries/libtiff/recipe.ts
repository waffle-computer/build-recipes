import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/**
 * Upstream "simple_tests" (test/CMakeLists.txt), minus:
 * test_ifd_loop_detection and test_RGBAImage, which open their images through a compiled-in
 * absolute host source path.
 */
export const SIMPLE_TESTS = [
  "test_signed_tags",
  "ascii_tag",
  "long_tag",
  "short_tag",
  "strip_rw",
  "rewrite",
  "raw_decode",
  "custom_dir",
  "rational_precision2double",
  "test_write_read_tags",
  "test_transferfunction_write_read",
  "custom_dir_EXIF_231",
  "defer_strile_loading",
  "defer_strile_writing",
  "test_directory",
  "test_IFD_enlargement",
  "testtypes",
  "test_open_options",
  "test_append_to_strip",
]

/** Upstream installs all the command-line tools together. */
const INSTALLED_TOOLS = [
  "fax2ps",
  "fax2tiff",
  "pal2rgb",
  "ppm2tiff",
  "raw2tiff",
  "tiff2bw",
  "tiff2pdf",
  "tiff2ps",
  "tiff2rgba",
  "tiffcmp",
  "tiffcp",
  "tiffcrop",
  "tiffdither",
  "tiffdump",
  "tiffinfo",
  "tiffmedian",
  "tiffset",
  "tiffsplit",
]

export default {
  cmakeOptions: () => [
    "-Dtiff-static=ON",
    "-Dtiff-tools=ON",
    "-Dtiff-tests=ON",
    "-Dtiff-contrib=OFF",
    "-Dtiff-docs=OFF",
    "-Dtiff-cxx=ON",
    "-Dtiff-opengl=OFF",
    "-Dzlib=ON",
    "-Dlibdeflate=ON",
    "-Djpeg=ON",
    "-Dold-jpeg=ON",
    "-Dzstd=ON",
    "-Djbig=OFF",
    "-Dlerc=OFF",
    "-Dlzma=OFF",
    "-Dwebp=OFF",
  ],
  libraryTargets: ["tiff", "tiffxx"].concat(INSTALLED_TOOLS),
  outputs: [
    "lib/libtiff.a",
    "lib/libtiffxx.a",
    "include/tiff.h",
    "include/tiffio.h",
    "include/tiffconf.h",
    "include/tiffio.hxx",
    "lib/cmake/tiff/TiffConfig.cmake",
  ],
  testPrograms: Object.fromEntries(
    SIMPLE_TESTS.map((name) => [name, { target: name, output: `test/${name}.wasm` }]).concat(
      ["tiffcp", "tiffinfo", "fax2ps"].map((name) => [
        name,
        { target: name, output: `tools/${name}.wasm` },
      ]),
    ),
  ),
  testData: { images: "test/images" },
} satisfies StaticLibraryRecipe
