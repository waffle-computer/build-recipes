import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { type WasiGuestVerification } from "@waffle-os/runtime/tooling"
import { wasiLibcLicenseTexts } from "../../../tools/notices/library-notices.ts"
import { PROGRAM_STACK_LINK_FLAG } from "../../../tools/threads/program-stack.ts"
import {
  createReceiptedWasiRecipe,
  expectedCompileFlags,
  expectedCLinkFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts"
import {
  jqConfigureArgs,
  jqDepthMacros,
  jqWasiDepthLimit,
  jqWasiMaxMemoryBytes,
  packageRoot,
  source,
  sourceLock,
} from "./build-config.ts"
import { buildJq, canonicalConfigOptionsLine } from "./build-jq.ts"

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

test("upstream jq archive and license closure are immutably pinned", () => {
  assert.equal(sourceLock.upstream.name, "jq")
  assert.equal(sourceLock.upstream.version, "1.8.2")
  assert.equal(sourceLock.upstream.tag, "jq-1.8.2")
  assert.equal(sourceLock.upstream.revision, "34f7186b86743a083a589741b6cea95293524108")
  assert.equal(
    sourceLock.upstream.archive,
    "https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-1.8.2.tar.gz",
  )
  assert.equal(
    sourceLock.upstream.archiveSha256,
    "71b8d6e8f5fe81f6c6d0d110e3892251f6ce76ed095abd315e26e6e1193af3af",
  )
  assert.equal(
    sha256(readFileSync(resolve(packageRoot, "LICENSE.jq"))),
    sourceLock.upstream.licenseSha256,
  )
  assert.equal(
    sha256(readFileSync(resolve(packageRoot, "licenses/oniguruma-COPYING.txt"))),
    sourceLock.upstream.bundled.oniguruma.licenseSha256,
  )
  for (const notice of sourceLock.upstream.bundled.oniguruma.sourceNotices) {
    assert.equal(
      sha256(readFileSync(resolve(packageRoot, "licenses", notice.fileName))),
      notice.sha256,
      notice.fileName,
    )
  }
  assert.ok(wasiLibcLicenseTexts().length > 0)
  for (const obsolete of [
    "LICENSE.jaq",
    "patches/jaq-wasi.patch",
    "scripts/build-jaq.ts",
    "scripts/jaq-source.test.ts",
    "licenses/defmt-parser-1.0.0",
    "licenses/hifijson-0.5.0",
    "licenses/wasi-libc.json",
  ]) {
    assert.equal(existsSync(resolve(packageRoot, obsolete)), false, `obsolete file: ${obsolete}`)
  }
})

test("inventory declares canonical jq install path and alias", () => {
  const manifest = JSON.parse(
    readFileSync(resolve(packageRoot, "package-artifacts.json"), "utf8"),
  ) as {
    readonly programs: readonly {
      readonly id: string
      readonly path: string
      readonly aliases: readonly string[]
    }[]
  }
  assert.equal(manifest.programs.length, 1)
  assert.equal(manifest.programs[0]?.id, "jq")
  assert.equal(manifest.programs[0]?.path, "/usr/bin/jq")
  assert.deepEqual(manifest.programs[0]?.aliases, ["/bin/jq"])
})

test("a folder that compilers cannot map is refused before configure runs", async (context) => {
  const fixture = createReceiptedWasiRecipe({})
  context.after(fixture.cleanup)
  for (const folder of ["path=one", "two words"]) {
    const build = buildJq({
      recipe: fixture.recipe,
      sourceDirectory: resolve(fixture.root, folder, "jq"),
      buildDirectory: resolve(fixture.root, "build"),
      prepare: async () => {},
      execute: (command) => assert.fail(`ran ${command}`),
      verifier: () => {},
    })
    await assert.rejects(build, /must not contain "=" or whitespace/)
  }
})

test("build recipe compiles upstream jq with shared K2 cwd routing and bounded WASI flags", async (context) => {
  const fixture = createReceiptedWasiRecipe({ env: { INHERITED: "yes" } })
  context.after(fixture.cleanup)
  const invocations: Array<{
    command: string
    args: readonly string[]
    cwd: string
    env: NodeJS.ProcessEnv
  }> = []
  const verified: Array<{ path: string; options: WasiGuestVerification | undefined }> = []
  const buildDir = resolve(fixture.root, "build")
  await buildJq({
    recipe: fixture.recipe,
    buildDirectory: buildDir,
    prepare: async () => {},
    execute: (command, args, options) => {
      invocations.push({ command, args, cwd: options.cwd, env: options.env })
    },
    verifier: (path, options) => verified.push({ path, options }),
  })
  assert.equal(invocations.length, 2)
  const configure = invocations[0]
  assert.ok(configure)
  assert.equal(configure.command, resolve(source, "configure"))
  assert.deepEqual(configure.args, jqConfigureArgs)
  assert.equal(configure.env.INHERITED, "yes")
  assert.equal(configure.env.WASI_SDK_PATH, fixture.sdk)
  assert.equal(configure.env.CC, fixture.config.linker)
  assert.equal(configure.env.AR, resolve(fixture.sdk, "bin/llvm-ar"))
  assert.equal(configure.env.ARFLAGS, "crD")
  assert.equal(configure.env.SOURCE_DATE_EPOCH, "0")
  assert.equal(configure.env.LC_ALL, "C")
  assert.equal(configure.env.TZ, "UTC")
  const cflags = configure.env.CFLAGS ?? ""
  assert.match(cflags, /-Oz\b/)
  assert.match(cflags, /-D_WASI_EMULATED_SIGNAL\b/)
  assert.match(cflags, /-ffile-prefix-map=.*=jq-1\.8\.2/)
  for (const macro of jqDepthMacros) {
    assert.ok(cflags.includes(`-D${macro}=${jqWasiDepthLimit}`), `missing ${macro}`)
  }
  const ldflags = configure.env.LDFLAGS ?? ""
  assert.equal(ldflags.split(" ").filter((flag) => flag === "--no-wasm-opt").length, 1)
  assert.ok(ldflags.includes(`-Wl,--max-memory=${jqWasiMaxMemoryBytes}`))
  assert.ok(ldflags.includes(PROGRAM_STACK_LINK_FLAG))
  assert.ok(ldflags.includes("-lwasi-emulated-signal"))
  assert.ok(ldflags.includes(`-Wl,${fixture.config.processObject}`))
  assert.ok(cflags.includes(expectedCompileFlags.join(" ")))
  assert.ok(ldflags.includes(expectedCLinkFlags.join(" ")))
  const make = invocations[1]
  assert.ok(make)
  assert.equal(make.command, "make")
  assert.equal(make.args[0], "-C")
  assert.equal(verified.length, 1)
  assert.equal(verified[0]?.path, resolve(buildDir, "jq"))
  assert.deepEqual(verified[0]?.options, { sdk: fixture.sdk, profile: "shared" })
  assert.ok(canonicalConfigOptionsLine.includes("--with-oniguruma=builtin"))
  assert.ok(!canonicalConfigOptionsLine.includes(fixture.config.sysroot))
})
