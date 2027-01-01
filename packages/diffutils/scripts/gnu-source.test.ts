import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { test } from "node:test"
import { CHECKOUT_PATH_MAP } from "../../../tools/offline/build-paths.ts"
import {
  createReceiptedWasiRecipe,
  expectedCompileFlags,
  expectedCLinkFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts"
import { PROGRAM_STACK_LINK_FLAG } from "../../../tools/threads/program-stack.ts"
import { buildDiffutils, packageRoot } from "./build-diffutils.ts"
import { sourceLock } from "./build-config.ts"

test("GNU source archive is pinned", () => {
  assert.equal(sourceLock.upstream.version, "3.12")
  assert.match(sourceLock.upstream.archiveSha256, /^[0-9a-f]{64}$/)
  assert.ok(sourceLock.upstream.archive.endsWith("diffutils-3.12.tar.xz"))
  assert.equal(sourceLock.upstream.archiveBytes, 1938800)
  assert.ok(
    readFileSync(resolve(packageRoot, "LICENSE.gnu"), "utf8").includes(
      "GNU GENERAL PUBLIC LICENSE",
    ),
  )
})

test("inventory declares all four guests with canonical install paths", () => {
  const manifest = JSON.parse(
    readFileSync(resolve(packageRoot, "package-artifacts.json"), "utf8"),
  ) as {
    readonly programs: readonly {
      readonly id: string
      readonly path: string
      readonly aliases: readonly string[]
    }[]
  }
  assert.deepEqual(
    manifest.programs.map((program) => program.id),
    ["diff", "cmp", "diff3", "sdiff"],
  )
  assert.deepEqual(
    manifest.programs.map((program) => program.path),
    ["/usr/bin/diff", "/usr/bin/cmp", "/usr/bin/diff3", "/usr/bin/sdiff"],
  )
  for (const { id, aliases } of manifest.programs) assert.deepEqual(aliases, [`/bin/${id}`])
})

test("build recipe compiles all four optimized guests", async (context) => {
  const fixture = createReceiptedWasiRecipe({ env: { INHERITED: "yes" } })
  context.after(fixture.cleanup)
  const invocations: Array<{ command: string; args: readonly string[]; env: NodeJS.ProcessEnv }> =
    []
  const verified: Array<{ path: string; options: unknown }> = []
  await buildDiffutils({
    recipe: fixture.recipe,
    buildDir: resolve(fixture.root, "build"),
    prepare: async () => {},
    execute: (command, args, options) => {
      invocations.push({ command, args, env: options.env })
    },
    verifier: (path, options) => verified.push({ path, options }),
  })
  // Each route is configured, compiled, linked and copied.
  assert.equal(invocations.length, 8)
  const configure = invocations[0]
  assert.ok(configure)
  assert.ok(configure.command.endsWith("/.sources/diffutils/configure"))
  assert.ok(configure.args.includes("--disable-nls"))
  assert.ok(configure.args.includes("ac_cv_path_PR_PROGRAM=pr"))
  assert.ok(configure.args.includes("gl_cv_func_strcasecmp_works=yes"))
  assert.match(configure.env.CFLAGS ?? "", /-Oz/)
  assert.ok((configure.env.CFLAGS ?? "").includes(CHECKOUT_PATH_MAP))
  assert.ok((configure.env.LDFLAGS ?? "").includes(fixture.config.processObject))
  assert.ok((configure.env.CFLAGS ?? "").includes(expectedCompileFlags.join(" ")))
  assert.ok((configure.env.LDFLAGS ?? "").includes(expectedCLinkFlags.join(" ")))
  assert.ok((configure.env.LDFLAGS ?? "").includes(PROGRAM_STACK_LINK_FLAG))
  assert.equal(configure.env.CC, fixture.config.linker)
  assert.equal(configure.env.WASI_SDK_PATH, fixture.sdk)
  assert.equal(configure.env.INHERITED, "yes")
  assert.ok(!(configure.env.LDFLAGS ?? "").includes("waffle-continuation-fork.o"))
  assert.deepEqual(invocations[2]?.args.slice(-2), ["diff", "cmp"])
  const forkConfigure = invocations[4]
  assert.deepEqual(forkConfigure?.args, configure.args)
  assert.match(forkConfigure?.env.CFLAGS ?? "", /-D_WAFFLE_CONTINUATION_FORK/)
  assert.match(forkConfigure?.env.LDFLAGS ?? "", /waffle-continuation-fork\.o/)
  const forkTargets = invocations[6]
  assert.ok(forkTargets)
  assert.deepEqual(forkTargets.args.slice(-2), ["diff3", "sdiff"])
  assert.ok((forkConfigure?.env.LDFLAGS ?? "").includes(PROGRAM_STACK_LINK_FLAG))
  const common = { sdk: fixture.sdk, profile: "shared", target: "wasm32-wasip1" }
  const forked = { ...common, forkProfile: "continuation" }
  assert.deepEqual(
    verified.map(({ options }) => options),
    [common, common, forked, forked],
  )
})

test("a changed compile recipe rebuilds every object, and an unchanged one keeps them", async (context) => {
  const first = createReceiptedWasiRecipe({})
  const second = createReceiptedWasiRecipe({})
  context.after(first.cleanup)
  context.after(second.cleanup)
  const buildDir = resolve(first.root, "build")
  const lib = resolve(buildDir, "diffutils-gnu-c/lib")
  const object = resolve(lib, "libdiffutils_a-fnmatch.o")
  const compiled: boolean[] = []
  const build = (recipe: typeof first.recipe) =>
    buildDiffutils({
      recipe,
      buildDir,
      prepare: async () => {},
      execute: (_command, args) => {
        if (!args.includes(lib)) return
        // Like make, compile the object only when it is missing.
        compiled.push(!existsSync(object))
        mkdirSync(dirname(object), { recursive: true })
        writeFileSync(object, "object")
      },
      verifier: () => {},
    })
  await build(first.recipe)
  await build(first.recipe)
  await build(second.recipe)
  assert.deepEqual(compiled, [true, false, true])
})
