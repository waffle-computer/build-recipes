import { STATIC_LIBRARY, type StaticLibrary } from "./static-libraries.ts"

/** Static libraries Blender links directly; each brings its own dependencies. */
export const BLENDER_STATIC_LIBRARIES: readonly StaticLibrary[] = [
  STATIC_LIBRARY.LIBJPEG_TURBO,
  STATIC_LIBRARY.LIBPNG,
  STATIC_LIBRARY.ZLIB,
  STATIC_LIBRARY.ZSTD,
  STATIC_LIBRARY.FMT,
  STATIC_LIBRARY.FREETYPE,
  STATIC_LIBRARY.OPENEXR,
  STATIC_LIBRARY.PUGIXML,
  STATIC_LIBRARY.ONETBB,
  STATIC_LIBRARY.EIGEN,
  STATIC_LIBRARY.OPENSUBDIV,
  STATIC_LIBRARY.OPENCOLORIO,
  STATIC_LIBRARY.OPENIMAGEIO,
]

/** Packages besides packages/static-libs whose files are inputs of the Blender build. */
export const BLENDER_INPUT_PACKAGES = [
  "packages/blender",
  "packages/epoxy-wink",
  "packages/python",
  "packages/webgpu-sdk",
  "packages/wink",
] as const
