import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { CHECKOUT_PATH_MAP } from "../../../tools/offline/checkout-paths.ts"
import {
  createReceiptedWasiRecipe,
  expectedSjljCompileFlags,
  expectedCLinkFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts"
import { buildDiffutils, packageRoot } from "./build-diffutils.ts"
import { sourceLock } from "./build-config.ts"

test("GNU source archive and local adaptation are immutably pinned", () => {
  assert.equal(sourceLock.upstream.version, "3.12")
  assert.match(sourceLock.upstream.archiveSha256, /^[0-9a-f]{64}$/)
  assert.ok(sourceLock.upstream.archive.endsWith("diffutils-3.12.tar.xz"))
  const patch = readFileSync(resolve(packageRoot, "patches/gnu-wasi.patch"), "utf8")
  const paths = Array.from(patch.matchAll(/^--- a\/(\S+)$/gm), (match) => match[1])
  assert.deepEqual(paths, [
    "lib/signal.in.h",
    "lib/getdtablesize.c",
    "lib/pclose.c",
    "lib/popen.c",
    "lib/sigaction.c",
    "lib/time_rz.c",
    "lib/mktime.c",
    "src/system.h",
    "src/dir.c",
    "src/util.c",
  ])
  assert.ok(patch.includes("__wasi__"))
  assert.ok(!patch.includes("/work/tmp/"))
  assert.ok(
    readFileSync(resolve(packageRoot, "LICENSE.gnu"), "utf8").includes(
      "GNU GENERAL PUBLIC LICENSE",
    ),
  )
})

test("inventory declares only diff and cmp guests with canonical install paths", () => {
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
    ["diff", "cmp"],
  )
  assert.deepEqual(
    manifest.programs.map((program) => program.path),
    ["/usr/bin/diff", "/usr/bin/cmp"],
  )
  assert.deepEqual(manifest.programs[1]?.aliases, ["/bin/cmp"])
})

test("build recipe compiles only optimized diff and cmp guests", async (context) => {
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
  assert.equal(invocations.length, 3)
  const configure = invocations[0]
  assert.ok(configure)
  assert.ok(configure.command.endsWith("/.sources/diffutils/configure"))
  assert.ok(configure.args.includes("--disable-nls"))
  assert.match(configure.env.CFLAGS ?? "", /-Oz/)
  assert.ok((configure.env.CFLAGS ?? "").includes(CHECKOUT_PATH_MAP))
  assert.ok((configure.env.LDFLAGS ?? "").includes(fixture.config.processObject))
  assert.ok((configure.env.CFLAGS ?? "").includes(expectedSjljCompileFlags.join(" ")))
  assert.ok((configure.env.LDFLAGS ?? "").includes(expectedCLinkFlags.join(" ")))
  assert.equal(configure.env.CC, fixture.config.linker)
  assert.equal(configure.env.WASI_SDK_PATH, fixture.sdk)
  assert.equal(configure.env.INHERITED, "yes")
  const targets = invocations[2]
  assert.ok(targets)
  assert.deepEqual(targets.args.slice(-2), ["diff", "cmp"])
  assert.equal(verified.length, 2)
  for (const check of verified) {
    assert.deepEqual(check.options, { sdk: fixture.sdk, profile: "shared" })
  }
})
