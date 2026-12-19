/** How Blender is configured: its features, and the memory its programs link with. */

const MIB = 1024 * 1024

/**
 * Main-thread stack. Blender assumes a native 8 MiB stack, and wasi-libc gives secondary threads
 * the main stack's size unless their creator asks for another.
 */
export const BLENDER_STACK_BYTES = 8 * MIB
/**
 * Linear memory. The runtime keeps a shared memory's large maximum only when the initial size
 * exceeds its 32 MiB threaded default; its ceiling for a shared memory is 3.75 GiB.
 */
export const BLENDER_INITIAL_MEMORY_BYTES = 1024 * MIB
export const BLENDER_MAX_MEMORY_BYTES = 3840 * MIB
/** Reserve the initial heap for Blender, its libraries and thread stacks. */
export const BLENDER_IMAGE_LIMIT_MB =
  (BLENDER_MAX_MEMORY_BYTES - BLENDER_INITIAL_MEMORY_BYTES) / MIB

const ON = [
  "WITH_STATIC_LIBS",
  "WITH_TBB",
  "WITH_PYTHON",
  "WITH_OPENSUBDIV",
  "WITH_OPENGL_BACKEND",
  "WITH_GHOST_WAYLAND",
  "WITH_BULLET",
  "WITH_FREESTYLE",
  "WITH_IK_ITASC",
  "WITH_IK_SOLVER",
  "WITH_MOD_REMESH",
  "WITH_UV_SLIM",
  "WITH_IO_WAVEFRONT_OBJ",
  "WITH_IO_PLY",
  "WITH_IO_STL",
] as const

const OFF_BY_REASON = {
  /** One window system and one GPU backend: Wayland, linked directly, with OpenGL on Wink. */
  platform: [
    "WITH_GHOST_X11",
    "WITH_GHOST_SDL",
    "WITH_GHOST_WAYLAND_DYNLOAD",
    "WITH_GHOST_CSD",
    "WITH_VULKAN_BACKEND",
    "WITH_INPUT_NDOF",
    "WITH_XR_OPENXR",
  ],
  /** Nothing here can open a sound device yet. */
  audio: [
    "WITH_AUDASPACE",
    "WITH_CODEC_SNDFILE",
    "WITH_JACK",
    "WITH_OPENAL",
    "WITH_PIPEWIRE",
    "WITH_PULSEAUDIO",
    "WITH_RUBBERBAND",
    "WITH_SDL_AUDIO",
  ],
  /** Optional features whose libraries are not built for Wasm. */
  libraries: [
    "WITH_ALEMBIC",
    "WITH_CODEC_FFMPEG",
    "WITH_CYCLES",
    "WITH_CYCLES_DEVICE_CUDA",
    "WITH_CYCLES_DEVICE_HIP",
    "WITH_CYCLES_DEVICE_OPTIX",
    "WITH_DRACO",
    "WITH_FFTW3",
    "WITH_FRIBIDI",
    "WITH_GMP",
    "WITH_HARFBUZZ",
    "WITH_HARU",
    "WITH_HYDRA",
    "WITH_IMAGE_OPENJPEG",
    "WITH_IMAGE_WEBP",
    "WITH_INTERNATIONAL",
    "WITH_IO_FBX",
    "WITH_LIBMV",
    "WITH_MANIFOLD",
    "WITH_MATERIALX",
    "WITH_MESHOPTIMIZER",
    "WITH_MOD_FLUID",
    "WITH_MOD_OCEANSIM",
    "WITH_NANOVDB",
    "WITH_OPENIMAGEDENOISE",
    "WITH_OPENVDB",
    "WITH_POTRACE",
    "WITH_QUADRIFLOW",
    "WITH_USD",
  ],
  /** Build conveniences that need a host toolchain, a release library tree or a native linker. */
  build: [
    "WITH_BLENDER_THUMBNAILER",
    "WITH_BUILDINFO",
    "WITH_COMPILER_SIMD",
    "WITH_GPU_SHADER_CPP_COMPILATION",
    "WITH_LIBS_PRECOMPILED",
    "WITH_LINKER_LLD",
    "WITH_LINKER_MOLD",
    "WITH_TBB_MALLOC_PROXY",
    "WITH_UI_TESTS_HEADLESS",
  ],
  /**
   * The package installs Blender under /usr: program in bin, data in share/blender, and Python's
   * standard library next to CPython's own.
   */
  install: [
    "WITH_INSTALL_PORTABLE",
    "WITH_PYTHON_INSTALL",
    "WITH_PYTHON_INSTALL_NUMPY",
    "WITH_PYTHON_NUMPY",
  ],
} as const

export const BLENDER_INSTALL_PREFIX = "/usr"
/** Where the program is installed, and how upstream's test commands name it. */
export const BLENDER_PROGRAM = `${BLENDER_INSTALL_PREFIX}/bin/blender`

export function blenderFeatures(): readonly string[] {
  const on = ON.map((name) => `-D${name}=ON`)
  // Strict: a library Blender cannot find is an error, not a feature silently switched off.
  return on.concat(
    "-DWITH_STRICT_BUILD_OPTIONS=ON",
    Object.values(OFF_BY_REASON).flatMap((names) => names.map((name) => `-D${name}=OFF`)),
  )
}
