import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import {
  buildWasiGit,
  gitReleaseDir,
  gitWasiRecipe,
  gitSourceIdentity,
  gitStartupRouteId,
  gitWasiPackageRoot,
  monorepoRoot,
  sha256Hex,
} from "../scripts/build-git-wasi.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import {
  FAMILY_STATIC_LIBRARIES,
  readStaticLibraryLock,
  STATIC_LIBRARY,
} from "../../../tools/static-libraries.ts"
import {
  validatePreparedProgram,
  wasiBuildConfiguration,
  WASI_THREADS_TARGET,
  wasiTarget,
} from "@waffle-os/runtime/tooling"
import { verifyLinkedInventoryArtifacts } from "../../../tools/linked-artifacts.ts"
import {
  createReceiptedWasiRecipe,
  expectedCompileFlags,
  expectedCLinkFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts"
import lock from "../sources.lock.json" with { type: "json" }

const readPkg = (rel: string) => readFileSync(resolve(gitWasiPackageRoot, rel), "utf8")

test("git-wasi pins unmodified Git 2.56.0 and links the shared static zlib", () => {
  assert.equal(lock.schemaVersion, 2)
  assert.deepEqual(Object.keys(lock.upstream), ["git"])
  assert.equal(lock.upstream.git.version, "2.56.0")
  assert.equal(lock.upstream.git.commit, "a018953688f1b10bddf91bff8747068f5f4746a4")
  assert.match(lock.upstream.git.archiveSha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(lock.patches, [])
  assert.match(gitSourceIdentity(), /^[0-9a-f]{64}$/)
  assert.equal(
    sha256Hex(readFileSync(resolve(gitWasiPackageRoot, lock.upstream.git.licensePath))),
    lock.upstream.git.licenseSha256,
  )
  assert.deepEqual(FAMILY_STATIC_LIBRARIES[FAMILY.GIT_WASI], [STATIC_LIBRARY.ZLIB])
  assert.equal(readStaticLibraryLock(monorepoRoot).zlib.spdx, "Zlib")
  assert.match(lock.spdxClosure, /GPL-2\.0-only/)
  assert.match(lock.spdxClosure, /Zlib/)
  const manifest = JSON.parse(readPkg("package-artifacts.json")) as {
    readonly programs: readonly {
      readonly target: string
      readonly id: string
      readonly path: string
      readonly aliases: readonly string[]
    }[]
  }
  assert.equal(manifest.programs.length, 1)
  assert.equal(manifest.programs[0]?.id, "git")
  assert.equal(manifest.programs[0]?.target, WASI_THREADS_TARGET)
  assert.equal(manifest.programs[0]?.path, "/usr/bin/git")
  assert.deepEqual(manifest.programs[0]?.aliases, ["/bin/git"])
})

test("WASI Git build wires fork profile, command-cwd, exnref SjLj flags, and zero compat shims", async (context) => {
  const fixture = createReceiptedWasiRecipe({
    target: WASI_THREADS_TARGET,
    forkProfile: "continuation",
  })
  await assert.rejects(
    buildWasiGit({ recipe: { ...gitWasiRecipe, target: wasiTarget } }),
    /threads target/,
  )
  context.after(fixture.cleanup)
  const gitSrc = resolve(fixture.root, "git-src")
  const zlib = {
    includeDir: resolve(fixture.root, "zlib/include"),
    libDir: resolve(fixture.root, "zlib/lib"),
  }
  const releaseDir = resolve(fixture.root, "out")
  mkdirSync(gitSrc, { recursive: true })
  writeFileSync(resolve(gitSrc, "Makefile"), "# fixture\n")

  const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = []
  let capturedConfigMak = ""
  let makeLocale: string | undefined
  const verified: Array<{ wasmPath: string; sdk: string }> = []

  // Exercise the override even on hosts that already build in the C locale.
  const locale = process.env.LC_ALL
  context.after(() => {
    if (locale === undefined) delete process.env.LC_ALL
    else process.env.LC_ALL = locale
  })
  process.env.LC_ALL = "en_US.UTF-8"
  const built = await buildWasiGit({
    recipe: fixture.recipe,
    releaseDir,
    gitSourceDir: gitSrc,
    zlib: async () => zlib,
    prepare: async () => {},
    execute(command, args, cwd, options) {
      calls.push({ command, args, cwd })
      if (command === "make") {
        makeLocale = options?.env?.LC_ALL
        const dirIdx = args.indexOf("-C")
        const gitWork = args[dirIdx + 1]!
        capturedConfigMak = readFileSync(resolve(gitWork, "config.mak"), "utf8")
        writeFileSync(resolve(gitWork, "git"), "fixture-git")
      }
      return Buffer.alloc(0)
    },
    verify(wasmPath, sdk) {
      verified.push({ wasmPath, sdk })
    },
  })

  assert.equal(built.guest, resolve(releaseDir, "git.wasm"))
  assert.equal(calls.length, 2)
  assert.equal(calls[0]?.command, "flock")
  assert.equal(calls[1]?.command, "make")
  assert.equal(makeLocale, "C", "The order of Git's generated lists must not follow the machine")
  assert.ok(capturedConfigMak.includes(`-I${zlib.includeDir}`), capturedConfigMak)
  assert.ok(capturedConfigMak.includes(`-L${zlib.libDir}`), capturedConfigMak)
  assert.match(capturedConfigMak, /\s-Oz\b/)
  assert.ok(capturedConfigMak.includes("-D_WAFFLE_CONTINUATION_FORK"), capturedConfigMak)
  assert.ok(capturedConfigMak.includes(expectedCompileFlags.join(" ")), capturedConfigMak)
  assert.ok(capturedConfigMak.includes(expectedCLinkFlags.join(" ")), capturedConfigMak)
  assert.ok(capturedConfigMak.includes(fixture.config.processObject), capturedConfigMak)
  assert.ok(capturedConfigMak.includes(`--target=${WASI_THREADS_TARGET}`))
  assert.ok(capturedConfigMak.includes(`--sysroot=${fixture.config.sysroot}`))
  assert.match(capturedConfigMak, /-pthread/)
  assert.match(capturedConfigMak, /^ICONV_OMITS_BOM = YesPlease$/m)
  assert.doesNotMatch(capturedConfigMak, /NO_ICONV/)
  assert.ok(capturedConfigMak.includes(fixture.config.socketsObject), capturedConfigMak)
  assert.doesNotMatch(
    capturedConfigMak,
    /NO_PTHREADS|pthread_exit|-include|allow-undefined|NO_UNIX_SOCKETS|waffle-(fork|locks)\.o/,
  )
  assert.match(capturedConfigMak, /stack-size=1048576/)
  assert.match(
    capturedConfigMak,
    /--import-memory,--shared-memory,--export-memory,--max-memory=268435456/,
  )
  assert.match(capturedConfigMak, /PTHREAD_CFLAGS = -pthread/)
  assert.match(capturedConfigMak, /PTHREAD_LIBS = -lpthread/)
  assert.ok(capturedConfigMak.includes(fixture.config.forkObject), capturedConfigMak)
  assert.ok(capturedConfigMak.includes("HAVE_DEV_TTY = YesPlease"), capturedConfigMak)
  assert.doesNotMatch(capturedConfigMak, /NO_ST_BLOCKS_IN_STRUCT_STAT|waffle-git-compat|stubs/)
  assert.deepEqual(verified, [{ wasmPath: built.guest, sdk: fixture.sdk }])
})

/** Licenses of code Git bundles. They are files of their own, so no compiler reads them. */
const BUNDLED_LICENSE_SHA256: Readonly<Record<string, string>> = {
  "LGPL-2.1": "1922f45d2c49e390032c9c0ba6d7cac904087f7cec51af30c2b2ad022ce0e76a",
  "reftable/LICENSE": "8aa118e56e554e9086beb82494e8044d0856d5eb0b162a9061f3553a58f04d67",
  "sha1dc/LICENSE.txt": "9daac99c665ddc38fde6d7c91b9173c112d5e6c6e7e5f7d8bb8747c630efc83d",
}

function noticeSection(notices: string, heading: string): string {
  const start = `## ${heading}\n\n`
  const [, rest] = notices.split(start)
  assert.ok(rest !== undefined, `No notice section for ${heading}`)
  return rest.slice(0, rest.indexOf("\n\n## "))
}

test(
  "staged Git Wasm, Layer 3 fork verification, companions, notices, and receipts match",
  { skip: !process.env.GIT_WASI_CHECK_ARTIFACTS },
  () => {
    const wasmPath = resolve(gitWasiPackageRoot, "dist/git.wasm")
    const bytes = readFileSync(wasmPath)
    const receipt = JSON.parse(readPkg("dist/git.sizes.json")) as Record<string, unknown>
    const raw = receipt.raw as { sha256: string; bytes: number }
    const final = receipt.final as { sha256: string; bytes: number }
    assert.equal(sha256Hex(bytes), final.sha256)
    assert.equal(receipt.gitCommit, lock.upstream.git.commit)
    assert.deepEqual(receipt.patches, [])
    const derivation = JSON.parse(readPkg("dist/git-program.json")) as {
      input: { sha256: string }
    }
    assert.equal(derivation.input.sha256, raw.sha256)
    assert.deepEqual(brotliDecompressSync(readFileSync(`${wasmPath}.br`)), bytes)
    assert.deepEqual(gunzipSync(readFileSync(`${wasmPath}.gz`)), bytes)
    const notices = readPkg("dist/THIRD_PARTY_NOTICES.txt")
    assert.match(notices, /Git 2\.56\.0/)
    for (const [path, sha256] of Object.entries(BUNDLED_LICENSE_SHA256)) {
      assert.equal(sha256Hex(Buffer.from(noticeSection(notices, `git / ${path}`))), sha256, path)
    }
    assert.match(notices, /zlib 1\.4/)
    assert.match(notices, /wasi-libc/)
    const releaseWasm = resolve(gitReleaseDir, "git.wasm")
    verifyLinkedInventoryArtifacts([{ routeId: gitStartupRouteId, wasmPath: releaseWasm }])
    assert.equal(sha256Hex(readFileSync(releaseWasm)), raw.sha256)
    const config = wasiBuildConfiguration(gitWasiRecipe, {
      profile: true,
      forkProfile: "continuation",
      sockets: true,
    })
    assert.equal(receipt.libcRecipeIdentity, config.identity)
    assert.equal(
      receipt.libcSha256,
      sha256Hex(readFileSync(resolve(config.sysroot, "lib", WASI_THREADS_TARGET, "libc.a"))),
    )
    assert.equal(receipt.processObjectSha256, sha256Hex(readFileSync(config.processObject)))
    assert.equal(receipt.forkObjectSha256, sha256Hex(readFileSync(config.forkObject)))
    assert.equal(receipt.socketsObjectSha256, sha256Hex(readFileSync(config.socketsObject)))
    assert.deepEqual(JSON.parse(readPkg("dist/git.source.json")), lock)
    const prepared = validatePreparedProgram(derivation, bytes).receipt
    assert.equal(prepared.profile, "supervised-thread")
    assert.equal(prepared.fork, "continuation")
    const exports = WebAssembly.Module.exports(new WebAssembly.Module(bytes)).map(
      (entry) => entry.name,
    )
    for (const name of [
      "_start",
      "__wasi_thread_spawn",
      "wasi_thread_start",
      "__wafflify_rewind",
      "__wafflify_rewind_thread",
      "__wafflify_state",
      "__wafflify_arena",
      "__wafflify_abi",
    ]) {
      assert.ok(exports.includes(name), name)
    }
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes))
    const procImports = imports
      .filter((entry) => entry.module === "runtime_proc")
      .map((entry) => entry.name)
    for (const required of [
      "fork_reserve",
      "fork_resume",
      "__waffle_fatal",
      "__waffle_wait32",
      "__waffle_wait64",
      "exec",
      "waitid",
    ]) {
      assert.ok(procImports.includes(required), `git.wasm missing runtime_proc.${required}`)
    }
    assert.ok(!imports.some((entry) => entry.module === "wafflify" || entry.name === "flock"))
    assert.ok(
      !procImports.some((name) => ["fork_begin", "fork_exit", "fork_restore"].includes(name)),
    )
    assert.ok(!procImports.includes("cwd"), "git.wasm still imports retired runtime_proc.cwd")
    assert.ok(!procImports.includes("wait"), "git.wasm still imports retired runtime_proc.wait")
    assert.ok(
      !procImports.includes("wait_pid"),
      "git.wasm still imports retired runtime_proc.wait_pid",
    )
    const fsImports = imports
      .filter((entry) => entry.module === "runtime_fs")
      .map((entry) => entry.name)
    assert.ok(fsImports.includes("getcwd"), "git.wasm missing runtime_fs.getcwd")
  },
)
