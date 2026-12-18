import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"
import { LARGE_TEST_MEMORY } from "../../scripts/test-memory.ts"

/** libOpenImageIO_Util unit tests upstream registers with CTest. */
export const OIIO_UTIL_TESTS = [
  "argparse_test",
  "atomic_test",
  "span_test",
  "spinlock_test",
  "spin_rw_test",
  "ustring_test",
  "strutil_test",
  "fmath_test",
  "filesystem_test",
  "optparser_test",
  "hash_test",
  "parallel_test",
  "timer_test",
  "thread_test",
  "simd_test",
  "filter_test",
  "paramlist_test",
  "strongparam_test",
  "typedesc_test",
  "type_traits_test",
]

/** libOpenImageIO unit tests upstream registers with CTest. */
export const OIIO_IMAGE_TESTS = [
  "color_test",
  "image_span_test",
  "imagebuf_test",
  "imagecache_test",
  "imagebufalgo_test",
  "imagespec_test",
  "imageinout_test",
  "compute_test",
]

/** The formats Blender reads or writes through OpenImageIO, JPEG and OpenEXR. */
export const OIIO_FORMATS = [
  "openexr",
  "tiff",
  "jpeg",
  "bmp",
  "dds",
  "dpx",
  "hdr",
  "png",
  "psd",
  "targa",
]

/** Plugins that need no library, for formats nothing here reads. `null` stays: tests use it. */
const DISABLED_FORMATS = [
  "CINEON",
  "FITS",
  "ICO",
  "IFF",
  "PNM",
  "RLA",
  "SGI",
  "SOFTIMAGE",
  "TERM",
  "ZFILE",
]

/** Dependencies of the library and its formats. Configuration fails without one of them. */
const REQUIRED_DEPS = [
  "ZLIB",
  "PNG",
  "libjpeg-turbo",
  "TIFF",
  "OpenEXR",
  "OpenColorIO",
  "fmt",
  "Robinmap",
  "pugixml",
]

/** Optional upstream integrations with no pin in the store; each would otherwise be searched for. */
const DISABLED_INTEGRATIONS = [
  "PYTHON",
  "QT",
  "TBB",
  "FREETYPE",
  "OPENCV",
  "OPENVDB",
  "PTEX",
  "FFMPEG",
  "GIF",
  "LIBHEIF",
  "LIBRAW",
  "OPENJPEG",
  "OPENJPH",
  "WEBP",
  "JXL",
  "LIBUHDR",
  "DCMTK",
  "NUKE",
  "R3DSDK",
]

/**
 * Blender's OpenImageIO configuration (build_files/build_environment/cmake/openimageio.cmake)
 * limited to what the store pins: static, format plugins embedded in libOpenImageIO, no command
 * line tools, no Python. Work is spread over OIIO's own thread pool instead of oneTBB.
 */
export default {
  cmakeOptions: () =>
    [
      "-DEMBEDPLUGINS=ON",
      "-DOIIO_BUILD_TOOLS=OFF",
      "-DOIIO_BUILD_TESTS=ON",
      "-DBUILD_TESTING=ON",
      "-DBUILD_DOCS=OFF",
      "-DINSTALL_DOCS=OFF",
      "-DINSTALL_FONTS=OFF",
      "-DSTOP_ON_WARNING=OFF",
      "-DUSE_EXTERNAL_PUGIXML=ON",
      // Otherwise it installs its own copy of fmt's headers.
      "-DOIIO_INTERNALIZE_FMT=OFF",
      // An empty list builds no missing dependency locally; REQUIRED_DEPS fails closed instead.
      "-DOpenImageIO_BUILD_MISSING_DEPS=",
      `-DOpenImageIO_REQUIRED_DEPS=${REQUIRED_DEPS.join(";")}`,
      // OIIO's SIMD paths are SSE/AVX/NEON intrinsics; WebAssembly takes the scalar code.
      "-DUSE_SIMD=0",
      // Upstream's switch for shared CI machines. It allows timer_test's sleeps to run late and
      // shortens the benchmarks in the other unit tests. The libraries do not use it.
      "-DOIIO_CI=ON",
    ].concat(
      DISABLED_INTEGRATIONS.map((name) => `-DUSE_${name}=OFF`),
      DISABLED_FORMATS.map((name) => `-DENABLE_${name}=OFF`),
    ),
  libraryTargets: ["OpenImageIO_Util", "OpenImageIO"],
  outputs: [
    "lib/libOpenImageIO_Util.a",
    "lib/libOpenImageIO.a",
    "include/OpenImageIO/imageio.h",
    "include/OpenImageIO/imagebuf.h",
    "include/OpenImageIO/oiioversion.h",
    "lib/cmake/OpenImageIO/OpenImageIOConfig.cmake",
  ],
  testPrograms: Object.fromEntries(
    OIIO_UTIL_TESTS.concat(OIIO_IMAGE_TESTS).map((name) => [
      name,
      { target: name, output: `bin/${name}.wasm` },
    ]),
  ),
  // imagebufalgo_test grows to 1525 MiB (with OIIO_CI on, the same in every run) and imagebuf_test
  // to 312 MiB. The default maximum is 256 MiB.
  testMemory: LARGE_TEST_MEMORY,
  consumer: true,
  // The shell that filesystem_test's popen starts.
  consumerHelpers: ["sh"],
} satisfies StaticLibraryRecipe
