import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import {
  createDeterministicTarGz,
  hasSysrootOutputs,
  runtimeBuildInputs,
  stageProgram,
  WASI_THREADS_TARGET,
  wasiBuildConfiguration,
  wasiSysrootCommand,
} from "@waffle-os/runtime/tooling"
import {
  findLinkedRoute,
  guestVerification,
  verifyLinkedInventoryArtifacts,
} from "../../../tools/linked-artifacts.ts"
import {
  BTOP_CONFIG_MEMBER,
  BTOP_CONFIG_PATH,
  BTOP_HOME_DEFAULTS_FILENAME,
  verifyBtopHomeDefaults,
} from "../../../tools/payloads/btop.ts"
import { BTOP_PROGRAM_ID, FAMILY } from "../../../tools/release-schema.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { packageRoot, prepareSource, upstream, verifyCxxNotices } from "./source.ts"
import inventory from "../tests/linked.json" with { type: "json" }

const target = WASI_THREADS_TARGET
const recipe = {
  root: resolve(packageRoot, "../.."),
  waffle: runtimeBuildInputs().root,
  target,
  cpp: true,
}
const mode = { BUILD: "build", PREPARE: "prepare-only", RAW: "raw-only" } as const
const wasmName = "btop.wasm"
const dist = join(packageRoot, "dist")
const wasmPageBytes = 65536

export function argumentsForBuild(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      [mode.PREPARE]: { type: "boolean" },
      [mode.RAW]: { type: "boolean" },
      sysroot: { type: "string" },
      out: { type: "string" },
    },
  })
  if (values[mode.RAW]) {
    assert(!values[mode.PREPARE], "Choose one build mode")
    assert(values.sysroot && values.sysroot.trim(), "--raw-only requires --sysroot")
    assert(values.out && values.out.trim(), "--raw-only requires --out")
    return { mode: mode.RAW, sysroot: resolve(values.sysroot), out: resolve(values.out) }
  }
  assert(
    values.sysroot === undefined && values.out === undefined,
    "Only --raw-only accepts --sysroot and --out",
  )
  if (values[mode.PREPARE]) return { mode: mode.PREPARE }
  return { mode: mode.BUILD, out: join(packageRoot, ".build", wasmName) }
}

export function verifyExports(wasm: Uint8Array<ArrayBuffer>) {
  const mod = new WebAssembly.Module(wasm)
  const exports = WebAssembly.Module.exports(mod)
    .map(({ name, kind }) => [name, kind].join(":"))
    .toSorted()
  assert.deepEqual(exports, inventory.exports, "Unexpected btop exports")
}

function compile(source: string, sysroot: string, sdk: string, pages: number, out: string) {
  verifyCxxNotices(sysroot, target)
  const flags = [
    "-G",
    "Ninja",
    `-DCMAKE_TOOLCHAIN_FILE=${join(recipe.waffle, "cmake/waffle-toolchain.cmake")}`,
    "-DCMAKE_POLICY_DEFAULT_CMP0137=NEW",
    "-DCMAKE_BUILD_TYPE=Release",
    `-DWAFFLE_SDK_PATH=${sdk}`,
    `-DWAFFLE_SYSROOT=${sysroot}`,
    `-DWAFFLE_TARGET=${target}`,
    `-DWAFFLE_MAX_MEMORY=${pages * wasmPageBytes}`,
    "-DWAFFLE_EXCEPTIONS=ON",
    "-DWAFFLE_PROFILE=ON",
    "-DWAFFLE_SOCKETS=ON",
    "-DLINUX=ON",
    "-DBTOP_GPU=OFF",
    "-DBTOP_LTO=OFF",
    "-DBUILD_TESTING=OFF",
  ]
  const build = mkdtempSync(join(tmpdir(), "btop-build-"))
  try {
    // Upstream probes Git inside the tarball. Never stamp the enclosing recipe checkout.
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(source) }
    delete env.GIT_DIR
    delete env.GIT_WORK_TREE
    execFileSync("cmake", ["-S", source, "-B", build].concat(flags), { stdio: "inherit", env })
    execFileSync("cmake", ["--build", build, "--target", "btop", "-j1", "-v"], {
      stdio: "inherit",
      env,
    })
    const file = join(build, wasmName)
    verifyExports(readFileSync(file))
    mkdirSync(dirname(out), { recursive: true })
    copyFileSync(file, out)
  } finally {
    rmSync(build, { recursive: true, force: true })
  }
}

export function homeDefaults(stock: Uint8Array) {
  const archive = createDeterministicTarGz([
    { path: BTOP_CONFIG_MEMBER, bytes: stock, mode: 0o644 },
  ])
  verifyBtopHomeDefaults(archive, stock, BTOP_HOME_DEFAULTS_FILENAME)
  return archive
}

async function buildBtop() {
  const options = argumentsForBuild(process.argv.slice(2))
  if (options.mode === mode.RAW)
    assert(
      process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR?.trim(),
      "Set WAFFLE_UPSTREAM_ARCHIVE_DIR for --raw-only",
    )
  const source = await prepareSource()
  if (options.mode === mode.PREPARE) return
  const route = findLinkedRoute(FAMILY.BTOP, BTOP_PROGRAM_ID, target)
  assert(route?.threadMaximumPages, "Missing threaded btop contract")
  if (options.mode === mode.BUILD) {
    const [cmd, args] = wasiSysrootCommand(recipe)
    execFileSync(cmd, args, { cwd: recipe.root, stdio: "inherit" })
  }
  const config = wasiBuildConfiguration(
    { ...recipe, sysroot: options.sysroot },
    { profile: true, sockets: true },
  )
  assert(hasSysrootOutputs(config.sysroot, target, true), "Incomplete threaded C and C++ sysroot")
  compile(source, config.sysroot, config.sdk, route.threadMaximumPages, options.out)
  verifyLinkedInventoryArtifacts(
    [{ routeId: route.id, commandName: BTOP_PROGRAM_ID, wasmPath: options.out }],
    { sdk: config.sdk },
  )
  if (options.mode === mode.RAW) return
  const archive = homeDefaults(readFileSync(join(packageRoot, BTOP_CONFIG_PATH)))
  mkdirSync(dist, { recursive: true })
  const destination = join(dist, wasmName)
  const verification = { ...guestVerification(route), sdk: config.sdk }
  const receipt = await withPinnedProgramPreparation((prepare) =>
    stageProgram(options.out, destination, verification, undefined, {
      prepare: prepare(BTOP_PROGRAM_ID),
      emitReferences: false,
    }),
  )
  writeFileSync(join(dist, BTOP_HOME_DEFAULTS_FILENAME), archive)
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    upstreamRevision: upstream.commit,
    archiveSha256: upstream.archive.sha256,
    startupRouteId: route.id,
    profile: verification.profile,
    libcRecipeIdentity: config.identity,
    libcSha256: sha256Hex(readFileSync(join(config.sysroot, "lib", target, "libc.a"))),
    processObjectSha256: sha256Hex(readFileSync(config.processObject)),
    rawBytes: receipt.input.bytes,
    strippedBytes: receipt.output.bytes,
    brotliBytes: statSync(destination + ".br").size,
    gzipBytes: statSync(destination + ".gz").size,
    strippedSha256: receipt.output.sha256,
    operation: receipt.operation,
    transformer: receipt.transformer,
  }
  writeFileSync(join(dist, "btop.sizes.json"), JSON.stringify(sizes, null, 2) + "\n")
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await buildBtop()
