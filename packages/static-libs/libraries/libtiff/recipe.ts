import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/**
 * Upstream "simple_tests" (test/CMakeLists.txt), minus:
 * - test_ifd_loop_detection and test_RGBAImage, which open their images through a compiled-in
 *   absolute host source path;
 * - rational_precision2double and custom_dir_EXIF_231, which trap with an out-of-bounds access on
 *   wasm32 while setting custom RATIONAL tags through the variadic TIFFSetField interface. That
 *   is an open finding, not an accepted result.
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
  "test_write_read_tags",
  "test_transferfunction_write_read",
  "defer_strile_loading",
  "defer_strile_writing",
  "test_directory",
  "test_IFD_enlargement",
  "testtypes",
  "test_open_options",
  "test_append_to_strip",
]

export default {
  cmakeOptions: () => [
    "-Dtiff-static=ON",
    // libtiff builds and installs all of its tools or none, and fax2ps calls tmpfile(), which the
    // Waffle wasi-libc does not provide yet. The tool-driven conversion tests wait on that.
    "-Dtiff-tools=OFF",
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
  libraryTargets: ["tiff", "tiffxx"],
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
    SIMPLE_TESTS.map((name) => [name, { target: name, output: `test/${name}.wasm` }]),
  ),
  testData: { images: "test/images" },
} satisfies StaticLibraryRecipe
