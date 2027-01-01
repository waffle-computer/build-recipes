import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import {
  createDeterministicTarGz,
  PROGRAM_MAX_MEMORY_BYTES,
  runtimeBuildInputs,
  stageProgram,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
} from "@waffle-os/runtime/tooling"
import {
  findLinkedRoute,
  guestVerification,
  verifyLinkedInventoryArtifacts,
} from "../../../tools/linked-artifacts.ts"
import { cPathMap } from "../../../tools/offline/build-paths.ts"
import { parseRawOnlyArgs } from "../../../tools/offline/raw-only-args.ts"
import { FAMILY, FILE_MAGIC, payloadFilename } from "../../../tools/release-schema.ts"
import { STATIC_LIBRARY } from "../../../tools/static-libraries.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { ensureStaticLibraries } from "../../static-libs/scripts/static-libs.ts"
import { configure } from "./configure.ts"
import { compileDatabase } from "./database.ts"
import { prepareSource, root, upstream } from "./source.ts"

const family = FAMILY.FILE
const PREPARE_ONLY = "--prepare-only"
const STACK_BYTES = 1024 * 1024
const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
const route = findLinkedRoute(family, family, wasiTarget)
assert.ok(route, "Missing linked route for file")

type Configuration = ReturnType<typeof wasiBuildConfiguration>

interface Build {
  readonly source: string
  readonly config: Configuration
  /** The sysroot of a build without a network. Other builds install the pinned one. */
  readonly offlineSysroot: string | undefined
}

async function buildEnvironment({ source, config, offlineSysroot }: Build, build: string) {
  const libraries = await ensureStaticLibraries(
    [STATIC_LIBRARY.ZLIB, STATIC_LIBRARY.BZIP2],
    wasiTarget,
    offlineSysroot ? { hydratedSysroot: offlineSysroot, storeRoot: join(build, "store") } : {},
  )
  const installed = Array.from(libraries.values())
  const flags = (values: readonly string[]) => values.join(" ")
  return {
    ...process.env,
    CC: `${config.linker} --target=${wasiTarget} --sysroot=${config.sysroot}`,
    AR: join(config.sdk, "bin/llvm-ar"),
    NM: join(config.sdk, "bin/llvm-nm"),
    RANLIB: join(config.sdk, "bin/llvm-ranlib"),
    CPPFLAGS: flags(installed.map(({ includeDir }) => `-I${includeDir}`)),
    CFLAGS: flags(
      ["-Oz", "-flto", cPathMap(source, "file"), cPathMap(build, "build")].concat(config.cFlags),
    ),
    LDFLAGS: flags(
      [`-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`, `-Wl,-z,stack-size=${STACK_BYTES}`].concat(
        config.cLinkFlags,
        installed.map(({ libDir }) => `-L${libDir}`),
      ),
    ),
  }
}

async function compile(request: Build, out: string) {
  const build = mkdtempSync(join(tmpdir(), "file-wasi-"))
  try {
    const env = await buildEnvironment(request, build)
    const options = [`--host=${wasiTarget}`, "--enable-zlib", "--enable-bzlib"]
    const make = configure(request.source, build, options, env)
    // Libtool would put the objects among the link flags into the library too.
    make("src", ["magic.h", "libmagic.la", "LDFLAGS="])
    make("src", ["file"])
    mkdirSync(dirname(out), { recursive: true })
    copyFileSync(join(build, "src/file"), out)
  } finally {
    rmSync(build, { recursive: true, force: true })
  }
}

async function buildRaw(source: string, out: string, offlineSysroot?: string) {
  const config = wasiBuildConfiguration(
    { ...recipe, sysroot: offlineSysroot },
    { profile: true, forkProfile: route!.forkProfile },
  )
  await compile({ source, config, offlineSysroot }, out)
  verifyLinkedInventoryArtifacts([{ routeId: route!.id, wasmPath: out }], { sdk: config.sdk })
  return config
}

async function stage(raw: string, sdk: string, database: Buffer) {
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const destination = join(dist, "file.wasm")
  const receipt = await withPinnedProgramPreparation((prepare) =>
    stageProgram(raw, destination, { ...guestVerification(route!), sdk }, undefined, {
      prepare: prepare(family),
      emitReferences: false,
    }),
  )
  const payload = createDeterministicTarGz([{ path: "magic.mgc", bytes: database, mode: 0o644 }])
  writeFileSync(join(dist, payloadFilename(family, FILE_MAGIC.name)), payload)
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    archiveSha256: upstream.archiveSha256,
    rawBytes: receipt.input.bytes,
    strippedBytes: receipt.output.bytes,
    brotliBytes: statSync(`${destination}.br`).size,
    gzipBytes: statSync(`${destination}.gz`).size,
    databaseBytes: database.length,
    databaseArchiveBytes: payload.byteLength,
  }
  writeFileSync(join(dist, "file.sizes.json"), `${JSON.stringify(sizes, null, 2)}\n`)
}

const args = process.argv.slice(2)
const rawOnly = parseRawOnlyArgs(args)
const source = await prepareSource()
if (rawOnly) {
  assert.ok(rawOnly.sysroot, "--raw-only needs --sysroot")
  compileDatabase(source)
  await buildRaw(source, rawOnly.outputPath, rawOnly.sysroot)
} else if (args[0] !== PREPARE_ONLY) {
  assert.equal(args.length, 0, `Unknown arguments: ${args.join(" ")}`)
  const [command, commandArgs] = wasiSysrootCommand(recipe)
  execFileSync(command, commandArgs, { cwd: recipe.root, stdio: "inherit" })
  const raw = join(root, ".build/file.wasm")
  const { sdk } = await buildRaw(source, raw)
  await stage(raw, sdk, compileDatabase(source))
}
