import assert from "node:assert/strict"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { describe, test } from "bun:test"
import {
  PROGRAM_MAX_MEMORY_BYTES,
  WASI_THREADS_TARGET,
  wasiTarget,
} from "@waffle-os/runtime/tooling"
import { requiredSourceInputsForFamily } from "../../../tools/staged-cache/program-key.ts"
import {
  evaluateSpdxExpression,
  LICENSE_CATEGORY,
  LICENSE_POLICY,
} from "../../../tools/program-spdx.ts"
import {
  CANONICAL_FAMILIES,
  COPYLEFT_OPT_IN_FAMILIES,
  FAMILY,
} from "../../../tools/release-schema.ts"
import {
  compiledSourceNotices,
  readCompiledSources,
} from "../../../tools/notices/compiled-sources.ts"
import { staticLibraryCacheKeys } from "../../../tools/staged-cache/static-library-key.ts"
import {
  COPYLEFT_STATIC_LIBRARIES,
  FAMILY_STATIC_LIBRARIES,
  NATIVE_TARGET,
  readStaticLibraryLock,
  STATIC_LIBRARY,
  STATIC_LIBRARY_GROUPS,
  STATIC_LIBS_DRIVER_FILES,
  STATIC_LIBS_DRIVER_TREES,
  STATIC_LIBS_LOCK_PATH,
  STATIC_LIBS_PACKAGE_DIR,
  staticLibraryClosure,
  staticLibraryDirectory,
  staticLibraryNotices,
  staticLibraryUpstream,
  trackedLicensePath,
  type StaticLibrary,
} from "../../../tools/static-libraries.ts"
import { ONETBB_TESTS } from "../libraries/onetbb/recipe.ts"
import { CONSUMER_DIRECTORY, loadRecipe } from "../scripts/recipe.ts"
import { repoRoot } from "../scripts/paths.ts"
import { sha256Hex, STORE_RECEIPT, verifyStoreEntry, writeStoreReceipt } from "../scripts/store.ts"
import {
  admittedTestMemory,
  DEFAULT_TEST_MEMORY,
  LARGE_TEST_MEMORY,
  type TestProgramMemory,
} from "../scripts/test-memory.ts"

const lock = readStaticLibraryLock(repoRoot)
const libraries = Object.values(STATIC_LIBRARY)
const STATIC_LIBS_FIXTURES = "packages/static-libs/fixtures"
const KEY_TEST_TIMEOUT_MS = 120_000

describe("static-libs lock", () => {
  test("every library has a recipe, a runtime test and verified license copies", async () => {
    for (const library of libraries) {
      const directory = resolve(repoRoot, staticLibraryDirectory(library))
      assert.ok(existsSync(join(directory, "recipe.ts")), `${library} recipe`)
      assert.ok(existsSync(join(directory, "test.ts")), `${library} runtime test`)
      const recipe = await loadRecipe(library, lock[library].targets[0]!)
      const headerOnly = recipe.libraryTargets.length === 0
      assert.equal(
        recipe.outputs.some((output) => output.startsWith("lib/") && output.endsWith(".a")),
        !headerOnly,
        `${library} installs an archive exactly when it has library targets`,
      )
      assert.ok(
        Object.keys(recipe.testPrograms ?? {}).length > 0 || recipe.consumer === true,
        `${library} runs upstream test programs or a consumer project on the runtime`,
      )
      assert.equal(
        existsSync(join(directory, CONSUMER_DIRECTORY, "CMakeLists.txt")),
        recipe.consumer === true,
        `${library} consumer project matches its recipe`,
      )
      assert.ok(
        recipe.outputs.some((output) => output.startsWith("include/")),
        `${library} header`,
      )
      const pin = lock[library]
      assert.ok(pin.licenses.length > 0, `${library} licenses`)
      const tracked = pin.licenses.map((license) => basename(trackedLicensePath(library, license)))
      assert.deepEqual(readdirSync(join(directory, "licenses")).toSorted(), tracked.toSorted())
      for (const license of pin.licenses) {
        const bytes = readFileSync(resolve(repoRoot, trackedLicensePath(library, license)))
        assert.equal(sha256Hex(bytes), license.sha256, `${library} ${license.path}`)
      }
      for (const patch of pin.patches) {
        const bytes = readFileSync(join(directory, patch.path))
        assert.equal(sha256Hex(bytes), patch.sha256, `${library} ${patch.path}`)
      }
    }
  })

  test("every library lists the upstream files it ships and their notices", () => {
    const lock = readStaticLibraryLock(repoRoot)
    for (const library of Object.values(STATIC_LIBRARY)) {
      const upstream = staticLibraryUpstream(repoRoot, library)
      assert.equal(readCompiledSources(upstream).pin, lock[library].archiveSha256, library)
      assert.equal(typeof compiledSourceNotices(upstream), "string")
    }
  })

  test("a family's notices carry the license files and compiled notices of what it links", () => {
    for (const family of CANONICAL_FAMILIES) {
      const shipped = staticLibraryNotices(repoRoot, family).join("\n")
      for (const library of FAMILY_STATIC_LIBRARIES[family] ?? []) {
        const compiled = compiledSourceNotices(staticLibraryUpstream(repoRoot, library))
        assert.ok(compiled.length > 0, `${library} compiled notices`)
        assert.ok(shipped.includes(compiled), `${family} ships the notices of ${library}`)
        for (const license of lock[library].licenses) {
          const text = readFileSync(resolve(repoRoot, trackedLicensePath(library, license)), "utf8")
          assert.ok(shipped.includes(text), `${family} ships ${library} ${license.path}`)
          const origin = license.url ?? lock[library].archive
          assert.ok(shipped.includes(origin), `${family} names the source of ${license.path}`)
        }
      }
    }
  })

  test("declared SPDX identifiers are permissive unless opted in, and record any selected branch", () => {
    for (const library of libraries) {
      const pin = lock[library]
      const copyleft = COPYLEFT_STATIC_LIBRARIES.has(library)
      const evaluated = evaluateSpdxExpression(
        pin.selectedFrom ?? pin.spdx,
        copyleft ? LICENSE_POLICY.COPYLEFT_OPT_IN : LICENSE_POLICY.PERMISSIVE,
        `static library ${library}`,
        { upstream: library },
      )
      assert.equal(evaluated.effectiveSpdx, pin.spdx, library)
      const category = copyleft ? LICENSE_CATEGORY.COPYLEFT : LICENSE_CATEGORY.PERMISSIVE
      assert.equal(evaluated.category, category, `${library} opt-in matches its license`)
    }
  })

  test("the library that compiles each file declares its license", () => {
    const files = [
      [STATIC_LIBRARY.FREETYPE, "src/autofit/ft-hb.c", "MIT-Modern-Variant"],
      [STATIC_LIBRARY.FREETYPE, "src/pcf/pcfutil.c", "MIT-open-group"],
      [STATIC_LIBRARY.LIBJPEG_TURBO, "rdppm.c", "HPND-Pbmplus"],
      [STATIC_LIBRARY.LIBTIFF, "libtiff/tif_lzw.c", "BSD-4.3TAHOE"],
    ] as const
    for (const [library, path, license] of files) {
      const notices = compiledSourceNotices(staticLibraryUpstream(repoRoot, library))
      assert.ok(notices.includes(`## ${library} / ${path}`), path)
      assert.ok(lock[library].spdx.split(" AND ").includes(license), `${path} needs ${license}`)
    }
  })

  test("only copyleft opt-in families link copyleft static libraries", () => {
    const optIn: ReadonlySet<string> = new Set(COPYLEFT_OPT_IN_FAMILIES)
    for (const [family, linked] of Object.entries(FAMILY_STATIC_LIBRARIES)) {
      const closure = staticLibraryClosure(lock, linked)
      const copyleft = closure.filter((library) => COPYLEFT_STATIC_LIBRARIES.has(library))
      if (copyleft.length > 0)
        assert.ok(optIn.has(family), `${family} links ${copyleft.join(", ")}`)
    }
  })

  test("dependencies are pinned for every target of their dependents", () => {
    for (const library of libraries) {
      for (const dependency of lock[library].dependencies) {
        for (const target of lock[library].targets) {
          assert.ok(lock[dependency].targets.includes(target), `${dependency} for ${library}`)
        }
      }
    }
  })

  test("groups partition the libraries and depend only on the same or earlier groups", () => {
    const grouped = Object.values(STATIC_LIBRARY_GROUPS).flat()
    assert.deepEqual(grouped.toSorted(), libraries.toSorted())
    const seen = new Set<string>()
    for (const members of Object.values(STATIC_LIBRARY_GROUPS)) {
      for (const member of members) seen.add(member)
      for (const library of staticLibraryClosure(lock, members)) {
        assert.ok(seen.has(library), `${library} belongs to a later group than its dependents`)
      }
    }
  })

  test("family library lists are complete dependency closures", () => {
    for (const [family, roots] of Object.entries(FAMILY_STATIC_LIBRARIES)) {
      assert.deepEqual(staticLibraryClosure(lock, roots ?? []), roots, family)
    }
  })

  test("linking families carry the lock, driver and library recipes as source inputs", () => {
    const inputs = requiredSourceInputsForFamily(FAMILY.GIT_WASI)
    assert.ok(inputs.requiredFiles.includes(STATIC_LIBS_LOCK_PATH))
    for (const file of STATIC_LIBS_DRIVER_FILES)
      assert.ok(inputs.requiredFiles.includes(file), file)
    for (const tree of STATIC_LIBS_DRIVER_TREES)
      assert.ok(inputs.requiredTrees.includes(tree), tree)
    assert.ok(inputs.requiredTrees.includes(staticLibraryDirectory(STATIC_LIBRARY.ZLIB)))
    assert.ok(!inputs.requiredTrees.includes(staticLibraryDirectory(STATIC_LIBRARY.ZSTD)))
    for (const tree of inputs.requiredTrees)
      assert.ok(!`${STATIC_LIBS_FIXTURES}/`.startsWith(`${tree}/`), `${tree} contains fixtures`)
  })
})

/** A disk-only copy of the key inputs, with no Git metadata, like a hydrated source archive. */
function keyFixture(): string {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "static-libs-keys-"))
  for (const path of [
    "waffle-sdk.lock.json",
    STATIC_LIBS_LOCK_PATH,
    "packages/static-libs/libraries",
  ].concat(STATIC_LIBS_DRIVER_FILES, STATIC_LIBS_DRIVER_TREES)) {
    cpSync(resolve(repoRoot, path), join(root, path), { recursive: true })
  }
  return root
}

const NOTICE_MODULES = "tools/notices"

/** Modules in `tools/notices` that `entry` runs, followed through their imports. */
function noticeModules(entry: string, found = new Set<string>()): ReadonlySet<string> {
  const source = readFileSync(resolve(repoRoot, entry), "utf8")
  for (const { path } of new Bun.Transpiler({ loader: "ts" }).scanImports(source)) {
    const module = path.startsWith(".") ? join(dirname(entry), path) : path
    if (dirname(module) !== NOTICE_MODULES || found.has(module)) continue
    found.add(module)
    noticeModules(module, found)
  }
  return found
}

describe("static-library cache keys", () => {
  test("every module that checks notices is a driver input", () => {
    const entries = readdirSync(resolve(repoRoot, STATIC_LIBS_PACKAGE_DIR, "scripts"))
    const modules = entries.flatMap((name) =>
      Array.from(noticeModules(`${STATIC_LIBS_PACKAGE_DIR}/scripts/${name}`)),
    )
    assert.ok(modules.includes(`${NOTICE_MODULES}/license-files.ts`))
    const missing = modules.filter((module) => !STATIC_LIBS_DRIVER_FILES.includes(module))
    assert.deepEqual(missing, [])
  })

  test(
    "a recipe change rekeys the library and its dependents only",
    () => {
      const root = keyFixture()
      try {
        const options = { root, storeRoot: join(root, "store") }
        const roots: readonly StaticLibrary[] = [STATIC_LIBRARY.MINIZIP_NG, STATIC_LIBRARY.ZSTD]
        const before = staticLibraryCacheKeys(roots, WASI_THREADS_TARGET, options)
        assert.deepEqual(Array.from(before.keys()), [
          STATIC_LIBRARY.ZLIB,
          STATIC_LIBRARY.MINIZIP_NG,
          STATIC_LIBRARY.ZSTD,
        ])
        assert.deepEqual(staticLibraryCacheKeys(roots, WASI_THREADS_TARGET, options), before)
        const recipe = join(root, staticLibraryDirectory(STATIC_LIBRARY.ZLIB), "recipe.ts")
        writeFileSync(recipe, `${readFileSync(recipe, "utf8")}// changed\n`)
        const after = staticLibraryCacheKeys(roots, WASI_THREADS_TARGET, options)
        assert.notEqual(after.get(STATIC_LIBRARY.ZLIB), before.get(STATIC_LIBRARY.ZLIB))
        assert.notEqual(after.get(STATIC_LIBRARY.MINIZIP_NG), before.get(STATIC_LIBRARY.MINIZIP_NG))
        assert.equal(after.get(STATIC_LIBRARY.ZSTD), before.get(STATIC_LIBRARY.ZSTD))
        const moved = staticLibraryCacheKeys(roots, WASI_THREADS_TARGET, {
          root,
          storeRoot: join(root, "elsewhere"),
        })
        assert.notEqual(moved.get(STATIC_LIBRARY.ZSTD), after.get(STATIC_LIBRARY.ZSTD))
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
    KEY_TEST_TIMEOUT_MS,
  )

  test("a library cannot be keyed for a target it is not pinned for", () => {
    assert.throws(
      () =>
        staticLibraryCacheKeys([STATIC_LIBRARY.ZSTD], "native", {
          root: repoRoot,
          storeRoot: "/x",
        }),
      /zstd is not pinned for native/,
    )
  })
})

describe("static-library store", () => {
  test("verification rejects a wrong key and any content drift", () => {
    const entry = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "static-libs-store-"))
    try {
      mkdirSync(join(entry, "prefix/lib"), { recursive: true })
      writeFileSync(join(entry, "prefix/lib/libz.a"), "archive")
      const identity = { library: STATIC_LIBRARY.ZLIB, target: WASI_THREADS_TARGET, key: "k" }
      writeStoreReceipt(entry, identity)
      assert.equal(verifyStoreEntry(entry, "k").files.length, 1)
      assert.throws(() => verifyStoreEntry(entry, "other"), /different inputs/)
      writeFileSync(join(entry, "prefix/lib/libz.a"), "tampered")
      assert.throws(() => verifyStoreEntry(entry, "k"), /differs from its receipt/)
      writeFileSync(join(entry, "prefix/lib/libz.a"), "archive")
      writeFileSync(join(entry, "prefix/lib/extra.a"), "extra")
      assert.throws(() => verifyStoreEntry(entry, "k"), /differs from its receipt/)
      assert.ok(existsSync(join(entry, STORE_RECEIPT)))
    } finally {
      rmSync(entry, { recursive: true, force: true })
    }
  })
})

const MIB = 1024 * 1024
const PAGE = 64 * 1024

/** Memory the runtime would silently shrink or refuse, with the rule each one breaks. */
const INADMISSIBLE_THREADED_MEMORY: readonly [string, TestProgramMemory][] = [
  ["a maximum above 256 MiB with no initial memory", { maxBytes: 1024 * MIB }],
  [
    "a maximum above 256 MiB with initial memory at the 256 MiB program maximum",
    { initialBytes: 256 * MIB, maxBytes: 256 * MIB + PAGE },
  ],
  [
    "a maximum above the 3.75 GiB shared-memory ceiling",
    { initialBytes: 256 * MIB + PAGE, maxBytes: 3840 * MIB + PAGE },
  ],
  [
    "initial memory above the shared-memory ceiling",
    { initialBytes: 3840 * MIB + PAGE, maxBytes: 3840 * MIB + PAGE },
  ],
  ["initial memory above its maximum", { initialBytes: 128 * MIB, maxBytes: 64 * MIB }],
  ["a size that is not whole pages", { maxBytes: 64 * MIB + 1 }],
]

describe("oneTBB test parts", () => {
  test("every upstream program is in exactly one part", () => {
    assert.equal(new Set(ONETBB_TESTS).size, ONETBB_TESTS.length)
    assert.equal(ONETBB_TESTS.length, 120)
  })
})

describe("static-libs test memory", () => {
  test("recipes without testMemory link with the runtime's program maximum", () => {
    assert.deepEqual(DEFAULT_TEST_MEMORY, { maxBytes: PROGRAM_MAX_MEMORY_BYTES })
    assert.equal(admittedTestMemory(undefined, WASI_THREADS_TARGET), DEFAULT_TEST_MEMORY)
    assert.equal(admittedTestMemory(undefined, wasiTarget), DEFAULT_TEST_MEMORY)
  })

  test("threaded memory the runtime would not honor is refused at build time", () => {
    for (const [label, memory] of INADMISSIBLE_THREADED_MEMORY) {
      assert.throws(() => admittedTestMemory(memory, WASI_THREADS_TARGET), label)
    }
  })

  test("a threaded maximum above 256 MiB holds once initial memory clears 256 MiB", () => {
    const memory = { initialBytes: 256 * MIB + PAGE, maxBytes: 3840 * MIB }
    assert.equal(admittedTestMemory(memory, WASI_THREADS_TARGET), memory)
    assert.equal(LARGE_TEST_MEMORY.initialBytes, 256 * MIB + PAGE)
    assert.equal(admittedTestMemory(LARGE_TEST_MEMORY, WASI_THREADS_TARGET), LARGE_TEST_MEMORY)
  })

  test("non-threaded test programs keep the unshared 256 MiB program maximum", () => {
    assert.throws(() => admittedTestMemory({ maxBytes: 256 * MIB + PAGE }, wasiTarget))
    assert.throws(() => admittedTestMemory(LARGE_TEST_MEMORY, wasiTarget))
  })

  test("every recipe's test memory is admitted on each Wasm target it builds", async () => {
    for (const library of libraries) {
      for (const target of lock[library].targets) {
        if (target === NATIVE_TARGET) continue
        const recipe = await loadRecipe(library, target)
        assert.doesNotThrow(() => admittedTestMemory(recipe.testMemory, target), library)
      }
    }
  })
})
