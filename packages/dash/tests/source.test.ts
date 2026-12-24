import assert from "node:assert/strict"
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs"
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
  buildWasiDash,
  dashPackageRoot,
  dashReleaseDir,
  dashSourceIdentity,
  dashStartupRouteId,
  dashWasiRecipe,
  sha256Hex,
} from "../scripts/build-dash.ts"
import lock from "../sources.lock.json" with { type: "json" }

const readPkg = (rel: string) => readFileSync(resolve(dashPackageRoot, rel), "utf8")

test("dash pins dash 0.5.12 and its patch with verified licenses and notices", () => {
  assert.equal(lock.schemaVersion, 2)
  assert.equal(lock.upstream.dash.version, "0.5.12")
  assert.equal(lock.upstream.dash.archiveBytes, 246_054)
  assert.equal(
    lock.upstream.dash.archiveSha256,
    "6a474ac46e8b0b32916c4c60df694c82058d3297d8b385b74508030ca4a8f28a",
  )
  for (const { path, sha256 } of lock.patches) {
    assert.equal(sha256Hex(readFileSync(resolve(dashPackageRoot, path))), sha256, path)
  }
  assert.match(dashSourceIdentity(), /^[0-9a-f]{64}$/)
  assert.equal(
    sha256Hex(readFileSync(resolve(dashPackageRoot, lock.upstream.dash.licensePath))),
    lock.upstream.dash.licenseSha256,
  )
  const gpl2Text = readFileSync(
    resolve(dashPackageRoot, lock.upstream.dash.gpl2LicensePath),
    "utf8",
  )
  assert.equal(sha256Hex(gpl2Text), lock.upstream.dash.gpl2LicenseSha256)
  assert.match(gpl2Text, /GNU GENERAL PUBLIC LICENSE/)
  assert.match(gpl2Text, /Version 2, June 1991/)
  assert.match(gpl2Text, /TERMS AND CONDITIONS FOR COPYING, DISTRIBUTION AND MODIFICATION/)
  assert.match(gpl2Text, /END OF TERMS AND CONDITIONS/)
  assert.match(lock.spdxClosure, /BSD-3-Clause/)
  assert.match(lock.spdxClosure, /GPL-2\.0-or-later/)

  const manifest = JSON.parse(readPkg("package-artifacts.json")) as {
    readonly programs: readonly {
      readonly target: string
      readonly id: string
      readonly path: string
      readonly aliases: readonly string[]
    }[]
  }
  assert.equal(manifest.programs.length, 1)
  assert.equal(manifest.programs[0]?.id, "dash")
  assert.equal(manifest.programs[0]?.target, wasiTarget)
  assert.equal(manifest.programs[0]?.path, "/usr/bin/dash")
  assert.deepEqual(manifest.programs[0]?.aliases, ["/bin/dash", "/bin/sh", "/usr/bin/sh"])
})

test("WASI dash build wires continuation fork, exnref SjLj, 8 MiB stack, and zero macro hacks", async (context) => {
  const fixture = createReceiptedWasiRecipe({
    target: wasiTarget,
    forkProfile: "continuation",
  })
  context.after(fixture.cleanup)
  await assert.rejects(
    buildWasiDash({ recipe: { ...dashWasiRecipe, target: WASI_THREADS_TARGET } }),
    /wasm32-wasip1 target/,
  )

  const dashSrc = resolve(fixture.root, "dash-src")
  const releaseDir = resolve(fixture.root, "out")
  mkdirSync(resolve(dashSrc, "src"), { recursive: true })
  writeFileSync(resolve(dashSrc, "configure"), "#!/bin/sh\nexit 0\n")

  const calls: Array<{
    command: string
    args: readonly string[]
    cwd: string
    env?: NodeJS.ProcessEnv
  }> = []
  const verified: Array<{ wasmPath: string; sdk: string }> = []

  const built = await buildWasiDash({
    recipe: fixture.recipe,
    releaseDir,
    sourceDir: dashSrc,
    prepare: async () => {},
    execute(command, args, cwd, options) {
      calls.push({ command, args, cwd, env: options?.env })
      if (command === "make" && args[0]?.startsWith("-j")) {
        mkdirSync(resolve(cwd, "src"), { recursive: true })
        writeFileSync(resolve(cwd, "src/dash"), "fixture-dash")
      }
      return Buffer.alloc(0)
    },
    verify(wasmPath, sdk) {
      verified.push({ wasmPath, sdk })
    },
  })

  assert.equal(built.guest, resolve(releaseDir, "dash.wasm"))
  assert.equal(calls.length, 5)
  assert.equal(calls[0]?.command, "flock")
  assert.equal(calls[1]?.command, "./configure")
  assert.deepEqual(calls[1]?.args, [`--host=${wasiTarget}`])
  assert.deepEqual(calls[2]?.args, ["-C", "src", "builtins.def", "CFLAGS=-O2"])
  assert.deepEqual(calls[3]?.args, ["-C", "src", "builtins.h"])
  assert.equal(calls[4]?.command, "make")

  const cflags = calls[1]?.env?.CFLAGS ?? ""
  const ldflags = calls[1]?.env?.LDFLAGS ?? ""
  assert.ok(cflags.includes("-D_WAFFLE_CONTINUATION_FORK"), cflags)
  // A size level here would make shell loops slower. Clang uses the last level it is given.
  assert.deepEqual(cflags.match(/(?<=^| )-O\S+/g), ["-O3"], cflags)
  assert.ok(cflags.includes("-flto"), cflags)
  assert.ok(cflags.includes(expectedSjljCompileFlags.join(" ")), cflags)
  assert.doesNotMatch(cflags, /-Dvfork=|-Dwait3=|HAVE_WAIT3|waffle-fork\.o/)
  assert.ok(ldflags.includes(expectedCLinkFlags.join(" ")), ldflags)
  assert.ok(ldflags.includes(fixture.config.processObject), ldflags)
  assert.ok(ldflags.includes(fixture.config.forkObject), ldflags)
  assert.match(ldflags, /--max-memory=268435456/)
  assert.match(ldflags, /stack-size=8388608/)
  assert.doesNotMatch(ldflags, /waffle-(fork|sockets|locks|main-envp)\.o|allow-undefined/)
  assert.deepEqual(verified, [{ wasmPath: built.guest, sdk: fixture.sdk }])
})

test("buildWasiDash preserves source timestamps so autotools generated files stay newer than inputs", async (context) => {
  const fixture = createReceiptedWasiRecipe({
    target: wasiTarget,
    forkProfile: "continuation",
  })
  context.after(fixture.cleanup)

  const dashSrc = resolve(fixture.root, "dash-src-timestamps")
  const releaseDir = resolve(fixture.root, "out-timestamps")
  mkdirSync(resolve(dashSrc, "src"), { recursive: true })

  const sourceInputs = ["configure.ac", "Makefile.am", "src/Makefile.am"]
  const generatedOutputs = ["aclocal.m4", "configure", "Makefile.in", "src/Makefile.in"]
  const inputDate = new Date("2022-01-10T00:00:00Z")
  const generatedDate = new Date("2022-12-09T00:00:00Z")

  for (const rel of sourceInputs) {
    const file = resolve(dashSrc, rel)
    writeFileSync(file, `# ${rel}\n`)
    utimesSync(file, inputDate, inputDate)
  }
  for (const rel of generatedOutputs) {
    const file = resolve(dashSrc, rel)
    writeFileSync(file, `# generated ${rel}\n`)
    utimesSync(file, generatedDate, generatedDate)
  }

  let checkedConfigureTimestamps = false
  await buildWasiDash({
    recipe: fixture.recipe,
    releaseDir,
    sourceDir: dashSrc,
    prepare: async () => {},
    execute(command, args, cwd) {
      if (command === "./configure") {
        const inputMtimes = sourceInputs.map((rel) => statSync(resolve(cwd, rel)).mtimeMs)
        const generatedMtimes = generatedOutputs.map((rel) => statSync(resolve(cwd, rel)).mtimeMs)
        const newestInput = Math.max(...inputMtimes)
        const oldestGenerated = Math.min(...generatedMtimes)
        assert.ok(
          oldestGenerated > newestInput,
          `Expected generated autotools files (${oldestGenerated}) to remain newer than inputs (${newestInput})`,
        )
        for (const rel of sourceInputs) {
          assert.equal(
            Math.floor(statSync(resolve(cwd, rel)).mtimeMs / 1000),
            Math.floor(inputDate.getTime() / 1000),
            `Lost timestamp on ${rel}`,
          )
        }
        for (const rel of generatedOutputs) {
          assert.equal(
            Math.floor(statSync(resolve(cwd, rel)).mtimeMs / 1000),
            Math.floor(generatedDate.getTime() / 1000),
            `Lost timestamp on ${rel}`,
          )
        }
        checkedConfigureTimestamps = true
      }
      if (command === "make" && args[0]?.startsWith("-j")) {
        mkdirSync(resolve(cwd, "src"), { recursive: true })
        writeFileSync(resolve(cwd, "src/dash"), "fixture-dash")
      }
      return Buffer.alloc(0)
    },
    verify() {},
  })

  assert.equal(checkedConfigureTimestamps, true)
})

test(
  "staged dash Wasm, ordinary continuation receipt, companions, notices, and receipts match",
  { skip: !process.env.DASH_CHECK_ARTIFACTS },
  () => {
    const wasmPath = resolve(dashPackageRoot, "dist/dash.wasm")
    const bytes = readFileSync(wasmPath)
    const receipt = JSON.parse(readPkg("dist/dash.sizes.json")) as Record<string, unknown>
    const raw = receipt.raw as { sha256: string; bytes: number }
    const final = receipt.final as { sha256: string; bytes: number }
    assert.equal(sha256Hex(bytes), final.sha256)
    assert.equal(receipt.dashVersion, lock.upstream.dash.version)
    assert.deepEqual(receipt.patches, lock.patches)

    const derivation = JSON.parse(readPkg("dist/dash-program.json")) as {
      input: { sha256: string }
    }
    assert.equal(derivation.input.sha256, raw.sha256)
    assert.deepEqual(brotliDecompressSync(readFileSync(`${wasmPath}.br`)), bytes)
    assert.deepEqual(gunzipSync(readFileSync(`${wasmPath}.gz`)), bytes)

    const notices = readPkg("dist/THIRD_PARTY_NOTICES.txt")
    assert.match(notices, /dash 0\.5\.12/)
    assert.match(notices, /GNU GENERAL PUBLIC LICENSE/)
    assert.match(notices, /Version 2, June 1991/)
    assert.match(notices, /TERMS AND CONDITIONS FOR COPYING, DISTRIBUTION AND MODIFICATION/)
    assert.match(notices, /END OF TERMS AND CONDITIONS/)
    assert.match(notices, /src\/bltin\/test\.c/)
    assert.match(notices, /src\/miscbltin\.c/)
    assert.match(notices, /src\/mksignames\.c/)
    assert.match(notices, /wasi-libc/)

    const releaseWasm = resolve(dashReleaseDir, "dash.wasm")
    verifyLinkedInventoryArtifacts([{ routeId: dashStartupRouteId, wasmPath: releaseWasm }])
    assert.equal(sha256Hex(readFileSync(releaseWasm)), raw.sha256)

    const config = wasiBuildConfiguration(dashWasiRecipe, {
      profile: true,
      forkProfile: "continuation",
    })
    assert.equal(receipt.libcRecipeIdentity, config.identity)
    assert.equal(
      receipt.libcSha256,
      sha256Hex(readFileSync(resolve(config.sysroot, "lib", wasiTarget, "libc.a"))),
    )
    assert.equal(receipt.processObjectSha256, sha256Hex(readFileSync(config.processObject)))
    assert.equal(receipt.forkObjectSha256, sha256Hex(readFileSync(config.forkObject)))
    assert.deepEqual(JSON.parse(readPkg("dist/dash.source.json")), lock)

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
      assert.ok(procImports.includes(required), `dash.wasm missing runtime_proc.${required}`)
    }
    assert.ok(
      !imports.some((entry) => entry.module === "wafflify" || entry.module === "runtime_net"),
    )
  },
)
