import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { staticLibsPackageRoot } from "./paths.ts"
import type { Runtime } from "@waffle-os/runtime"
import type { StaticLibrary, StaticLibraryTarget } from "../../../tools/static-libraries.ts"
import type { TestProgramMemory } from "./test-memory.ts"

/**
 * Opt-in wasi-libc emulation archives an upstream needs (`-D_WASI_EMULATED_<NAME>` plus
 * `-lwasi-emulated-<name>`). Consumers that link the library must link the same archives.
 */
export const WASI_EMULATION = {
  PROCESS_CLOCKS: "process-clocks",
  MMAN: "mman",
  GETPID: "getpid",
} as const

/** Guest directory a library's test programs, data and consumer are installed in and run from. */
export function guestTestDirectory(library: StaticLibrary): string {
  return `/static-libs/${library}`
}

/** Library subdirectory holding a recipe's consumer project (see `consumer`). */
export const CONSUMER_DIRECTORY = "consumer"
/** CMake target and guest program name of a recipe's consumer project. */
export const CONSUMER_PROGRAM = "consumer"

export type WasiEmulation = (typeof WASI_EMULATION)[keyof typeof WASI_EMULATION]

export interface RecipeContext {
  readonly target: StaticLibraryTarget
  /** True for wasm32-wasip1-threads. */
  readonly threaded: boolean
  /** True for the host build that native oracles link. */
  readonly native: boolean
  /**
   * Guest directory the upstream test programs run from, for upstreams that compile their test
   * data paths in.
   */
  readonly testDirectory: string
  /** Install prefix of a library in this build's dependency closure. */
  readonly prefix: (library: StaticLibrary) => string
}

export interface UpstreamTestProgram {
  /** CMake target that builds the program. */
  readonly target: string
  /** Built executable, relative to the CMake build directory. */
  readonly output: string
}

/**
 * How one pinned upstream is configured, built and installed. Recipes are plain data plus
 * option builders; the shared driver owns sources, toolchain, caching and installation.
 */
export interface StaticLibraryRecipe {
  /** Directory holding the top-level CMakeLists.txt, relative to the extracted source. */
  readonly cmakeSourceDir?: string
  readonly cmakeOptions: (context: RecipeContext) => readonly string[]
  /** CMake targets that produce the installed library; empty for a header-only library. */
  readonly libraryTargets: readonly string[]
  /** Installed files every build must produce, relative to the install prefix. */
  readonly outputs: readonly string[]
  /** Emulations the library itself needs; every consumer links them too. */
  readonly wasiEmulations?: readonly WasiEmulation[]
  /** Emulations only the upstream test programs need; consumers do not inherit them. */
  readonly testWasiEmulations?: readonly WasiEmulation[]
  /**
   * True when the library takes `flock` or `fcntl` record locks. libc.a fails them with ENOTSUP, so
   * every program that links the library also links Waffle's `waffle-locks.o` (`locks` in
   * `wasiBuildConfiguration`, `WAFFLE_LOCKS` in its CMake toolchain).
   */
  readonly fileLocks?: boolean
  /** Linear memory the upstream test programs and consumer link with (see `admittedTestMemory`). */
  readonly testMemory?: TestProgramMemory
  /** Upstream test executables built for Wasm targets and kept beside the install. */
  readonly testPrograms?: Readonly<Record<string, UpstreamTestProgram>>
  /** Upstream test files or directories copied from the extracted source tree, keyed by name. */
  readonly testData?: Readonly<Record<string, string>>
  /**
   * True when `libraries/<name>/consumer/` holds a CMake project whose `consumer` target links the
   * installed package through its exported CMake config or pkg-config file. The test harness
   * builds it against the published store entry and installs it beside the test programs, for
   * libraries whose upstream tests cannot run (header-only, or tests that need unpinned data).
   */
  readonly consumer?: boolean
  /** Other targets of the consumer project that a test needs as guest programs. */
  readonly consumerHelpers?: readonly string[]
}

/** A target may have different test programs and memory needs. */
export async function loadRecipe(
  library: StaticLibrary,
  target: StaticLibraryTarget,
): Promise<StaticLibraryRecipe> {
  const url = pathToFileURL(resolve(staticLibsPackageRoot, "libraries", library, "recipe.ts"))
  type Recipe = StaticLibraryRecipe | ((target: StaticLibraryTarget) => StaticLibraryRecipe)
  const { default: recipe } = (await import(url.href)) as { readonly default: Recipe }
  return typeof recipe === "function" ? recipe(target) : recipe
}

export interface GuestRun {
  readonly code: number
  readonly stdout: Uint8Array
  readonly stderr: string
}

/** What a library's runtime test sees: its programs and data installed in a live runtime. */
export interface LibraryTestContext {
  readonly runtime: Runtime
  readonly target: StaticLibraryTarget
  /** Guest directory holding the test programs and data files. */
  readonly directory: string
  /** Sorted file names in a staged test-data directory, relative to `directory`. */
  readonly listTestFiles: (relativeDirectory: string) => readonly string[]
  readonly run: (
    program: string,
    args: readonly string[],
    options?: {
      readonly stdin?: Uint8Array
      /** Working directory, `directory` unless set. */
      readonly cwd?: string
    },
  ) => Promise<GuestRun>
}

export type LibraryTest = (context: LibraryTestContext) => Promise<void>
