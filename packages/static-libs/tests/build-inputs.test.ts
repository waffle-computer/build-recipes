import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "bun:test"
import { WASI_THREADS_TARGET, wasiTarget } from "@waffle-os/runtime/tooling"
import {
  STATIC_LIBRARY_FIXED_ENV,
  staticLibraryBuildEnv,
  staticLibraryCacheKeys,
} from "../../../tools/staged-cache/static-library-key.ts"
import {
  readStaticLibraryLock,
  STATIC_LIBRARY,
  type StaticLibrary,
  type StaticLibraryLock,
} from "../../../tools/static-libraries.ts"
import { repoRoot } from "../scripts/sources.ts"
import {
  dependencySearchPaths,
  ensureStaticLibraries,
  installedDependencyClosure,
  type InstalledStaticLibrary,
} from "../scripts/static-libs.ts"
import { sha256Hex } from "../scripts/store.ts"

const lock = readStaticLibraryLock(repoRoot)
const KEY_TEST_TIMEOUT_MS = 120_000
const BUILD_TEST_TIMEOUT_MS = 900_000

/** Ambient settings that would change a CMake build if they reached it. */
const AMBIENT_BUILD_ENV = {
  CC: "/nonexistent/cc",
  CXX: "/nonexistent/c++",
  CFLAGS: "-g",
  CXXFLAGS: "-g",
  CPPFLAGS: "-DWAFFLE_AMBIENT_CPPFLAGS=1",
  LDFLAGS: "-Wl,--no-gc-sections",
  CMAKE_PREFIX_PATH: "/nonexistent/prefix",
  PKG_CONFIG_PATH: "/nonexistent/pkgconfig",
  CPATH: "/nonexistent/include",
  SOURCE_DATE_EPOCH: "1234567890",
} as const

function withoutAmbient(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !(name in AMBIENT_BUILD_ENV)))
}

function installedFixture(library: StaticLibrary): InstalledStaticLibrary {
  const prefix = `/store/${library}/prefix`
  return {
    library,
    target: WASI_THREADS_TARGET,
    key: library,
    entry: `/store/${library}`,
    prefix,
    includeDir: `${prefix}/include`,
    libDir: `${prefix}/lib`,
    testsDir: `/store/${library}/tests`,
    wasiEmulations: [],
  }
}

describe("static-library build environment", () => {
  test("ambient compiler, CMake and pkg-config settings never reach a build", () => {
    const env = staticLibraryBuildEnv({
      ...AMBIENT_BUILD_ENV,
      PATH: "/usr/bin",
      HOME: "/home/builder",
      WASI_SDK_PATH: "/opt/wasi-sdk",
      MISE_NINJA_VERSION: "1.13.2",
      GITHUB_TOKEN: "secret",
    })
    assert.deepEqual(env, {
      PATH: "/usr/bin",
      HOME: "/home/builder",
      WASI_SDK_PATH: "/opt/wasi-sdk",
      MISE_NINJA_VERSION: "1.13.2",
      ...STATIC_LIBRARY_FIXED_ENV,
    })
  })

  test("an unmeasured development sysroot is refused", () => {
    assert.throws(
      () => staticLibraryBuildEnv({ PATH: "/usr/bin", WAFFLE_DEV_SYSROOT: "/dev/sysroot" }),
      /Unset WAFFLE_DEV_SYSROOT/,
    )
  })

  test(
    "ambient settings leave every key unchanged",
    () => {
      const options = { root: repoRoot, storeRoot: "/store" }
      const libraries = [STATIC_LIBRARY.MINIZIP_NG]
      const clean = withoutAmbient(process.env)
      assert.deepEqual(
        staticLibraryCacheKeys(libraries, WASI_THREADS_TARGET, {
          ...options,
          env: { ...clean, ...AMBIENT_BUILD_ENV },
        }),
        staticLibraryCacheKeys(libraries, WASI_THREADS_TARGET, { ...options, env: clean }),
      )
    },
    KEY_TEST_TIMEOUT_MS,
  )

  test(
    "ambient CFLAGS cannot change a built archive",
    async () => {
      const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "waffle-static-env-"))
      const clean = withoutAmbient(process.env)
      try {
        const build = async (store: string, env: NodeJS.ProcessEnv) => {
          const installed = await ensureStaticLibraries([STATIC_LIBRARY.ZLIB], wasiTarget, {
            storeRoot: join(scratch, store),
            env,
          })
          const zlib = installed.get(STATIC_LIBRARY.ZLIB)
          assert.ok(zlib)
          return sha256Hex(readFileSync(join(zlib.libDir, "libz.a")))
        }
        const reference = await build("clean", clean)
        assert.equal(await build("ambient", { ...clean, ...AMBIENT_BUILD_ENV }), reference)
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
    },
    BUILD_TEST_TIMEOUT_MS,
  )
})

describe("static-library dependency closure", () => {
  // libdeflate -> zlib already exists; route minizip-ng through libdeflate to get two hops.
  const chained: StaticLibraryLock = {
    ...lock,
    [STATIC_LIBRARY.MINIZIP_NG]: {
      ...lock[STATIC_LIBRARY.MINIZIP_NG],
      dependencies: [STATIC_LIBRARY.LIBDEFLATE],
    },
  }
  const everything = new Map(
    [
      STATIC_LIBRARY.ZLIB,
      STATIC_LIBRARY.LIBDEFLATE,
      STATIC_LIBRARY.BROTLI,
      STATIC_LIBRARY.ZSTD,
    ].map((library) => [library, installedFixture(library)] as const),
  )

  test("a build sees its transitive dependencies and no undeclared sibling", () => {
    const closure = installedDependencyClosure(STATIC_LIBRARY.MINIZIP_NG, chained, everything)
    assert.deepEqual(
      closure.map((dependency) => dependency.library),
      [STATIC_LIBRARY.ZLIB, STATIC_LIBRARY.LIBDEFLATE],
    )
    const paths = dependencySearchPaths(closure)
    assert.deepEqual(paths.prefixes, ["/store/zlib/prefix", "/store/libdeflate/prefix"])
    assert.equal(
      paths.pkgConfigLibdir,
      "/store/zlib/prefix/lib/pkgconfig:/store/libdeflate/prefix/lib/pkgconfig",
    )
    assert.ok(!paths.pkgConfigLibdir.includes(STATIC_LIBRARY.BROTLI))
    assert.deepEqual(installedDependencyClosure(STATIC_LIBRARY.BROTLI, chained, everything), [])
  })

  test("a build refuses to start before its transitive dependencies are installed", () => {
    const partial = new Map([
      [STATIC_LIBRARY.LIBDEFLATE, installedFixture(STATIC_LIBRARY.LIBDEFLATE)],
    ])
    assert.throws(
      () => installedDependencyClosure(STATIC_LIBRARY.MINIZIP_NG, chained, partial),
      /minizip-ng needs zlib installed first/,
    )
  })
})
