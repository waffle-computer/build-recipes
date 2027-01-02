import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, test } from "bun:test"
import { WASI_THREADS_TARGET, wasiSysrootOutputs, wasiTarget } from "@waffle-os/runtime/tooling"
import {
  fileSha256,
  measureHostTool,
  resolveHostTool,
} from "../../../tools/staged-cache/primitives.ts"
import {
  STATIC_LIBRARY_FIXED_ENV,
  STATIC_LIBRARY_HOST_TOOL,
  STATIC_LIBRARY_SYSTEM_PATH,
  staticLibraryCacheKeys,
  staticLibraryHost,
} from "../../../tools/staged-cache/static-library-key.ts"
import {
  readStaticLibraryLock,
  STATIC_LIBRARY,
  type StaticLibrary,
  type StaticLibraryLock,
} from "../../../tools/static-libraries.ts"
import { repoRoot } from "../scripts/paths.ts"
import {
  dependencySearchPaths,
  ensureStaticLibraries,
  installedDependencyClosure,
  type InstalledStaticLibrary,
} from "../scripts/static-libs.ts"
import { sha256Hex } from "../scripts/store.ts"
import { writeFakeMise, writeFakeTool } from "./mise-fixture.ts"

const lock = readStaticLibraryLock(repoRoot)
const KEY_TEST_TIMEOUT_MS = 120_000
const BUILD_TEST_TIMEOUT_MS = 900_000
const SYSTEM_PATH = "/usr/bin:/bin"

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

/** What a static-library build may still see from its caller, besides PATH and the pinned SDK. */
const ALLOWED_BUILD_ENV: readonly string[] = ["HOME", "TMPDIR", "PATH", "WASI_SDK_PATH"].concat(
  Object.keys(STATIC_LIBRARY_FIXED_ENV),
)

function withoutAmbient(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !(name in AMBIENT_BUILD_ENV)))
}

/**
 * The caller's environment with mise shims for CMake and Ninja first on PATH, selecting the same
 * binaries the caller resolves, and a mise config whose `[env]` sets compiler flags.
 */
function miseEnv(scratch: string, clean: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const tools = join(scratch, "tools")
  mkdirSync(tools, { recursive: true })
  const names = [STATIC_LIBRARY_HOST_TOOL.CMAKE, STATIC_LIBRARY_HOST_TOOL.NINJA]
  for (const name of names) symlinkSync(resolveHostTool(name, repoRoot, clean), join(tools, name))
  const config = join(scratch, "mise-config")
  writeFileSync(config, "CFLAGS=-g\nCXXFLAGS=-g\nLDFLAGS=-Wl,--no-gc-sections\n")
  return {
    ...clean,
    PATH: `${writeFakeMise(join(scratch, "mise"), names)}:${clean.PATH}`,
    MISE_FAKE_TOOLS: tools,
    MISE_GLOBAL_CONFIG_FILE: config,
    MISE_ENV: "ci",
  }
}

function withScratch<T>(prefix: string, use: (scratch: string) => T): T {
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix))
  try {
    return use(scratch)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function withScratchAsync<T>(prefix: string, use: (scratch: string) => Promise<T>) {
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix))
  try {
    return await use(scratch)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** The files that the SDK expects in a built C library, without their content. Returns one of them. */
function fakeSysroot(directory: string): string {
  const outputs = wasiSysrootOutputs(wasiTarget)
  const list = join("share", wasiTarget, "sysroot-outputs.txt")
  for (const name of outputs.concat(list)) {
    const file = join(directory, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, name === list ? `${outputs.join("\n")}\n` : "one")
  }
  return join(directory, outputs[0]!)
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

/** Selects a fake CMake printing `version` through a mise shim, and checks what is measured. */
function measureShimmedCmake(scratch: string, shims: string, version: string) {
  const directory = join(scratch, version)
  const binary = writeFakeTool(directory, STATIC_LIBRARY_HOST_TOOL.CMAKE, version)
  const env = { PATH: `${shims}:${SYSTEM_PATH}`, MISE_FAKE_TOOLS: directory }
  const measured = measureHostTool(STATIC_LIBRARY_HOST_TOOL.CMAKE, [], repoRoot, env)
  assert.equal(resolveHostTool(STATIC_LIBRARY_HOST_TOOL.CMAKE, repoRoot, env), binary)
  assert.deepEqual(measured, {
    command: STATIC_LIBRARY_HOST_TOOL.CMAKE,
    version,
    binarySha256: fileSha256(binary),
  })
  return measured
}

describe("host tool resolution", () => {
  test.each(["mise", "mise-2026.12.2"])(
    "a shim pointing to %s fingerprints the selected binary",
    (executable) => {
      withScratch("waffle-host-tool-", (scratch) => {
        const shims = writeFakeMise(scratch, [STATIC_LIBRARY_HOST_TOOL.CMAKE], executable)
        assert.notDeepEqual(
          measureShimmedCmake(scratch, shims, "fixture-1"),
          measureShimmedCmake(scratch, shims, "fixture-2"),
        )
      })
    },
  )
})

describe("static-library build environment", () => {
  test(
    "ambient compiler, CMake, pkg-config and mise settings never reach a build",
    () => {
      withScratch("waffle-static-host-", (scratch) => {
        const clean = withoutAmbient(process.env)
        const env = Object.assign(miseEnv(scratch, clean), AMBIENT_BUILD_ENV, {
          GITHUB_TOKEN: "secret",
        })
        const host = staticLibraryHost(wasiTarget, repoRoot, env)
        assert.deepEqual(host.tools, staticLibraryHost(wasiTarget, repoRoot, clean).tools)
        for (const name of Object.keys(host.env)) assert.ok(ALLOWED_BUILD_ENV.includes(name), name)
        assert.deepEqual(
          host.env.PATH?.split(":"),
          Array.from(
            new Set(
              [dirname(host.tools.cmake), dirname(host.tools.ninja)].concat(
                STATIC_LIBRARY_SYSTEM_PATH,
              ),
            ),
          ),
        )
        assert.equal(host.env.SOURCE_DATE_EPOCH, STATIC_LIBRARY_FIXED_ENV.SOURCE_DATE_EPOCH)
      })
    },
    KEY_TEST_TIMEOUT_MS,
  )

  test("an offline replay cannot reuse a previous library store", async () => {
    await withScratchAsync("waffle-static-replay-", async (scratch) => {
      const offline = { hydratedSysroot: join(scratch, "sysroot") }
      const libraries = [STATIC_LIBRARY.ZLIB]
      await assert.rejects(
        ensureStaticLibraries(libraries, wasiTarget, offline),
        /fresh static library store/,
      )
      await assert.rejects(
        ensureStaticLibraries(libraries, wasiTarget, { ...offline, storeRoot: scratch }),
        /fresh static library store/,
      )
    })
  })

  test(
    "a C library of one's own reaches the build, and every change to it gives a new key",
    () => {
      withScratch("waffle-own-libc-", (scratch) => {
        const clean = withoutAmbient(process.env)
        const own = { ...clean, WAFFLE_DEV_SYSROOT: scratch }
        const library = fakeSysroot(join(scratch, wasiTarget))
        const keys = (env: NodeJS.ProcessEnv) =>
          staticLibraryCacheKeys([STATIC_LIBRARY.ZLIB], wasiTarget, {
            root: repoRoot,
            storeRoot: "/store",
            env,
          })
        const first = keys(own)
        writeFileSync(library, "two")
        const second = keys(own)
        assert.equal(staticLibraryHost(wasiTarget, repoRoot, own).env.WAFFLE_DEV_SYSROOT, scratch)
        assert.notDeepEqual(first, keys(clean))
        assert.notDeepEqual(second, keys(clean))
        assert.notDeepEqual(first, second)
      })
    },
    KEY_TEST_TIMEOUT_MS,
  )

  test(
    "ambient settings and mise configuration leave every key unchanged",
    () => {
      withScratch("waffle-static-key-", (scratch) => {
        const options = { root: repoRoot, storeRoot: "/store" }
        const libraries = [STATIC_LIBRARY.MINIZIP_NG]
        const clean = withoutAmbient(process.env)
        const keys = (env: NodeJS.ProcessEnv) =>
          staticLibraryCacheKeys(libraries, WASI_THREADS_TARGET, { ...options, env })
        const reference = keys(clean)
        assert.deepEqual(keys({ ...clean, ...AMBIENT_BUILD_ENV }), reference)
        assert.deepEqual(keys(miseEnv(scratch, clean)), reference)
      })
    },
    KEY_TEST_TIMEOUT_MS,
  )

  test(
    "ambient flags and mise [env] cannot change a built archive",
    async () => {
      await withScratchAsync("waffle-static-env-", async (scratch) => {
        const clean = withoutAmbient(process.env)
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
        assert.equal(await build("mise", miseEnv(join(scratch, "fixture"), clean)), reference)
      })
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
