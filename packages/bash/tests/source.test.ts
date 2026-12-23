import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import {
  validatePreparedProgram,
  wasiBuildConfiguration,
  WASI_THREADS_TARGET,
  wasiTarget,
} from "@waffle-os/runtime/tooling"
import { verifyLinkedInventoryArtifacts } from "../../../tools/linked-artifacts.ts"
import {
  createReceiptedWasiRecipe,
  expectedCLinkFlags,
  expectedSjljCompileFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts"
import {
  bashMainEnvpObjectPath,
  bashPackageRoot,
  bashReleaseDir,
  bashSourceIdentity,
  bashStartupRouteId,
  bashWasiRecipe,
  buildWasiBash,
  sha256Hex,
} from "../scripts/build-bash.ts"
import lock from "../sources.lock.json" with { type: "json" }

const readPkg = (rel: string) => readFileSync(resolve(bashPackageRoot, rel), "utf8")

test("bash pins unmodified GNU Bash 5.3 with verified licenses and bundled notices", () => {
  assert.equal(lock.schemaVersion, 2)
  assert.equal(lock.upstream.bash.version, "5.3")
  assert.equal(lock.upstream.bash.archiveBytes, 11_355_854)
  assert.equal(
    lock.upstream.bash.archiveSha256,
    "0d5cd86965f869a26cf64f4b71be7b96f90a3ba8b3d74e27e8e9d9d5550f31ba",
  )
  assert.deepEqual(lock.patches, [])
  assert.match(bashSourceIdentity(), /^[0-9a-f]{64}$/)
  assert.equal(
    sha256Hex(readFileSync(resolve(bashPackageRoot, lock.upstream.bash.licensePath))),
    lock.upstream.bash.licenseSha256,
  )
  assert.equal(
    sha256Hex(
      readFileSync(
        resolve(bashPackageRoot, lock.upstream.bash.bundledNotices.readline.licensePath),
      ),
    ),
    lock.upstream.bash.bundledNotices.readline.sha256,
  )
  assert.equal(
    sha256Hex(
      readFileSync(resolve(bashPackageRoot, lock.upstream.bash.bundledNotices.termcap.licensePath)),
    ),
    lock.upstream.bash.bundledNotices.termcap.sha256,
  )
  assert.match(lock.spdxClosure, /GPL-3\.0-or-later/)

  const manifest = JSON.parse(readPkg("package-artifacts.json")) as {
    readonly programs: readonly {
      readonly target: string
      readonly id: string
      readonly path: string
      readonly aliases: readonly string[]
    }[]
  }
  assert.equal(manifest.programs.length, 1)
  assert.equal(manifest.programs[0]?.id, "bash")
  assert.equal(manifest.programs[0]?.target, wasiTarget)
  assert.equal(manifest.programs[0]?.path, "/usr/bin/bash")
  assert.deepEqual(manifest.programs[0]?.aliases, ["/bin/bash"])
})

test("WASI bash build separates configure LDFLAGS from waffle-main-envp.o and compiles shell.o with -fno-inline", async (context) => {
  const fixture = createReceiptedWasiRecipe({
    target: wasiTarget,
    forkProfile: "continuation",
    extraLibraries: ["waffle-main-envp.o"],
  })
  context.after(fixture.cleanup)
  await assert.rejects(
    buildWasiBash({ recipe: { ...bashWasiRecipe, target: WASI_THREADS_TARGET } }),
    /wasm32-wasip1 target/,
  )

  const bashSrc = resolve(fixture.root, "bash-src")
  const releaseDir = resolve(fixture.root, "out")
  mkdirSync(bashSrc, { recursive: true })
  writeFileSync(resolve(bashSrc, "configure"), "#!/bin/sh\nexit 0\n")

  const calls: Array<{
    command: string
    args: readonly string[]
    cwd: string
    env?: NodeJS.ProcessEnv
  }> = []
  const verified: Array<{ wasmPath: string; sdk: string }> = []

  const built = await buildWasiBash({
    recipe: fixture.recipe,
    releaseDir,
    sourceDir: bashSrc,
    prepare: async () => {},
    execute(command, args, cwd, options) {
      calls.push({ command, args, cwd, env: options?.env })
      if (command === "make" && args.some((arg) => arg.startsWith("LDFLAGS="))) {
        writeFileSync(resolve(cwd, "bash"), "fixture-bash")
      }
      return Buffer.alloc(0)
    },
    verify(wasmPath, sdk) {
      verified.push({ wasmPath, sdk })
    },
  })

  assert.equal(built.guest, resolve(releaseDir, "bash.wasm"))
  assert.equal(calls.length, 4)
  assert.equal(calls[0]?.command, "flock")

  const configureCall = calls[1]!
  assert.equal(configureCall.command, "./configure")
  assert.ok(configureCall.args.includes(`--host=${wasiTarget}`))
  assert.ok(configureCall.args.includes("--without-bash-malloc"))
  assert.ok(configureCall.args.includes("--disable-nls"))
  assert.ok(configureCall.args.includes("--enable-net-redirections"))
  assert.ok(configureCall.args.includes("--enable-job-control"))
  assert.ok(configureCall.args.includes("--enable-readline"))

  const configureEnv = configureCall.env!
  assert.equal(configureEnv.CFLAGS_FOR_BUILD, "-std=gnu17 -DCROSS_COMPILING")
  assert.equal(configureEnv.bash_cv_wexitstatus_offset, "8")
  assert.equal(configureEnv.bash_cv_getcwd_malloc, "yes")
  assert.equal(configureEnv.bash_cv_pgrp_pipe, "yes")
  assert.equal(configureEnv.ac_cv_func_dlopen, "no")

  const cflags = configureEnv.CFLAGS ?? ""
  const configureLdflags = configureEnv.LDFLAGS ?? ""
  assert.ok(cflags.includes("-DNEED_EXTERN_PC"), cflags)
  assert.ok(cflags.includes("-D_WAFFLE_CONTINUATION_FORK"), cflags)
  // The compiler optimizes bash for size. Only `wasm-opt` runs at the speed level.
  assert.ok(cflags.includes("-Oz"), cflags)
  assert.ok(cflags.includes("-flto"), cflags)
  assert.ok(cflags.includes(expectedSjljCompileFlags.join(" ")), cflags)
  assert.doesNotMatch(cflags, /-Dvfork=|-Dwait3=|NO_MAIN_ENV_ARG/)

  assert.ok(configureLdflags.includes(expectedCLinkFlags.join(" ")), configureLdflags)
  assert.ok(configureLdflags.includes(fixture.config.processObject), configureLdflags)
  assert.ok(configureLdflags.includes(fixture.config.forkObject), configureLdflags)
  assert.ok(configureLdflags.includes(fixture.config.socketsObject), configureLdflags)
  assert.doesNotMatch(configureLdflags, /waffle-main-envp\.o/)

  const shellObjCall = calls[2]!
  assert.equal(shellObjCall.command, "make")
  assert.ok(shellObjCall.args.includes("shell.o"))
  const shellCflags = shellObjCall.args.find((arg) => arg.startsWith("CFLAGS=")) ?? ""
  assert.ok(shellCflags.includes("-fno-inline"), shellCflags)
  assert.ok(shellCflags.includes("-Oz"), shellCflags)
  assert.ok(shellCflags.includes("-flto"), shellCflags)

  const linkCall = calls[3]!
  assert.equal(linkCall.command, "make")
  const finalLdflags = linkCall.args.find((arg) => arg.startsWith("LDFLAGS=")) ?? ""
  assert.ok(finalLdflags.includes(bashMainEnvpObjectPath(fixture.config.sysroot)), finalLdflags)
  assert.deepEqual(verified, [{ wasmPath: built.guest, sdk: fixture.sdk }])
})

test(
  "staged bash Wasm, ordinary continuation receipt, companions, notices, and receipts match",
  { skip: !process.env.BASH_CHECK_ARTIFACTS },
  () => {
    const wasmPath = resolve(bashPackageRoot, "dist/bash.wasm")
    const bytes = readFileSync(wasmPath)
    const receipt = JSON.parse(readPkg("dist/bash.sizes.json")) as Record<string, unknown>
    const raw = receipt.raw as { sha256: string; bytes: number }
    const final = receipt.final as { sha256: string; bytes: number }
    assert.equal(sha256Hex(bytes), final.sha256)
    assert.equal(receipt.bashVersion, lock.upstream.bash.version)
    assert.deepEqual(receipt.patches, [])

    const derivation = JSON.parse(readPkg("dist/bash-program.json")) as {
      input: { sha256: string }
      operations: [{ optimizer: { flags: string[] } }]
    }
    assert.equal(derivation.input.sha256, raw.sha256)
    // At the size level `wasm-opt` keeps the Wasm exception that makes `[` slow in WebKit.
    const levels = derivation.operations[0].optimizer.flags.filter((flag) => flag.startsWith("-O"))
    assert.deepEqual(levels, ["-O3"])
    assert.deepEqual(brotliDecompressSync(readFileSync(`${wasmPath}.br`)), bytes)
    assert.deepEqual(gunzipSync(readFileSync(`${wasmPath}.gz`)), bytes)

    const notices = readPkg("dist/THIRD_PARTY_NOTICES.txt")
    assert.match(notices, /GNU Bash 5\.3/)
    assert.match(notices, /lib\/readline\/COPYING/)
    assert.match(notices, /lib\/termcap\/termcap\.c/)
    assert.match(notices, /Rocky Bernstein/)
    assert.match(notices, /GNU LESSER GENERAL PUBLIC LICENSE\n\s+Version 2\.1/)
    assert.match(notices, /wasi-libc/)

    const releaseWasm = resolve(bashReleaseDir, "bash.wasm")
    verifyLinkedInventoryArtifacts([{ routeId: bashStartupRouteId, wasmPath: releaseWasm }])
    assert.equal(sha256Hex(readFileSync(releaseWasm)), raw.sha256)

    const config = wasiBuildConfiguration(bashWasiRecipe, {
      profile: true,
      forkProfile: "continuation",
      sockets: true,
    })
    assert.equal(receipt.libcRecipeIdentity, config.identity)
    assert.equal(
      receipt.libcSha256,
      sha256Hex(readFileSync(resolve(config.sysroot, "lib", wasiTarget, "libc.a"))),
    )
    assert.equal(receipt.processObjectSha256, sha256Hex(readFileSync(config.processObject)))
    assert.equal(receipt.forkObjectSha256, sha256Hex(readFileSync(config.forkObject)))
    assert.equal(receipt.socketsObjectSha256, sha256Hex(readFileSync(config.socketsObject)))
    assert.equal(
      receipt.mainEnvpObjectSha256,
      sha256Hex(readFileSync(bashMainEnvpObjectPath(config.sysroot))),
    )
    assert.deepEqual(JSON.parse(readPkg("dist/bash.source.json")), lock)

    const prepared = validatePreparedProgram(derivation, bytes).receipt
    assert.equal(prepared.profile, "ordinary")
    assert.equal(prepared.fork, "continuation")

    const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes))
    const procImports = imports
      .filter((entry) => entry.module === "runtime_proc")
      .map((entry) => entry.name)
    for (const required of [
      "fork_reserve",
      "fork_resume",
      "__waffle_fatal",
      "exec",
      "waitid",
      "pipe2",
      "tty_ioctl",
    ]) {
      assert.ok(procImports.includes(required), `bash.wasm missing runtime_proc.${required}`)
    }
    assert.ok(!imports.some((entry) => entry.module === "wafflify"))
  },
)
