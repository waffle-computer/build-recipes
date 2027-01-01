import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve, dirname } from "node:path"
import { parseArgs } from "node:util"
import {
  PROGRAM_MAX_MEMORY_BYTES,
  runtimeBuildInputs,
  stageProgram,
  wasiSysrootCommand,
} from "@waffle-os/runtime/tooling"
import {
  findLinkedRoute,
  guestVerification,
  verifyLinkedInventoryArtifacts,
} from "../../../tools/linked-artifacts.ts"
import { cPathMap } from "../../../tools/offline/build-paths.ts"
import { configArchive, configFilename } from "../../../tools/payloads/stock-config.ts"
import { programBuildConfiguration } from "../../../tools/threads/program-stack.ts"
import { FAMILY, STOCK_CONFIGS } from "../../../tools/release-schema.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { root, prepareSource, upstream } from "./source.ts"

const family = FAMILY.FASTFETCH
const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
const features = ["IMAGE_LOGO", "ZLIB", "THREADS", "WORDEXP", "LUA", "LIBZFS", "WCWIDTH", "LTO"]
const wasm = "fastfetch.wasm"
const mode = { raw: "raw-only", prepare: "prepare-only" } as const

function compile(
  source: string,
  config: ReturnType<typeof programBuildConfiguration>,
  out: string,
) {
  const build = mkdtempSync(join(tmpdir(), "fastfetch-"))
  try {
    // version.c uses __DATE__ and __TIME__. Use the release commit time for both links.
    const options = {
      stdio: "inherit",
      env: { ...process.env, SOURCE_DATE_EPOCH: String(upstream.sourceDateEpoch) },
    } as const
    const flags = [
      "-S",
      source,
      "-B",
      build,
      "-G",
      "Ninja",
      "-DCMAKE_SYSTEM_NAME=WASI",
      "-DCMAKE_SYSTEM_PROCESSOR=wasm32",
      "-DWASI=ON",
      "-DCMAKE_BUILD_TYPE=Release",
      "-DCMAKE_C_FLAGS_RELEASE=-Oz -DNDEBUG",
      `-DCMAKE_C_COMPILER=${config.linker}`,
      `-DCMAKE_C_COMPILER_TARGET=${config.target}`,
      `-DCMAKE_SYSROOT=${config.sysroot}`,
      `-DCMAKE_C_FLAGS=${config.cFlags.join(" ")} ${cPathMap(source, "fastfetch")} ${cPathMap(build, "build")}`,
      `-DCMAKE_C_STANDARD_LIBRARIES=${config.cLinkFlags.join(" ")} -Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`,
      "-DCMAKE_C_LINKER_DEPFILE_SUPPORTED=OFF",
      // Otherwise the embedded help depends on whether the host can minify it with Python.
      "-DCMAKE_DISABLE_FIND_PACKAGE_Python=ON",
      "-DSET_TWEAK=OFF",
      "-DBUILD_FLASHFETCH=OFF",
      "-DBINARY_LINK_TYPE=static",
      "-DDEFAULT_STRUCTURE=Title:OS:Kernel:Uptime",
    ].concat(features.map((feature) => `-DENABLE_${feature}=OFF`))
    execFileSync("cmake", flags, options)
    execFileSync("ninja", ["-C", build, family, "-j3"], options)
    mkdirSync(dirname(out), { recursive: true })
    copyFileSync(join(build, family), out)
  } finally {
    rmSync(build, { recursive: true, force: true })
  }
}

async function build() {
  const { values } = parseArgs({
    options: {
      [mode.raw]: { type: "boolean" },
      [mode.prepare]: { type: "boolean" },
      sysroot: { type: "string" },
      out: { type: "string" },
    },
  })
  const raw = values[mode.raw]
  if (raw) {
    assert(
      !values[mode.prepare] && values.sysroot?.trim() && values.out?.trim(),
      "--raw-only needs --sysroot and --out",
    )
    assert(
      process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR?.trim(),
      "Set WAFFLE_UPSTREAM_ARCHIVE_DIR for --raw-only",
    )
  } else {
    assert(
      values.sysroot === undefined && values.out === undefined,
      "Only --raw-only accepts --sysroot and --out",
    )
  }
  const source = await prepareSource()
  if (values[mode.prepare]) return
  if (!raw) {
    const [cmd, args] = wasiSysrootCommand(recipe)
    execFileSync(cmd, args, { cwd: recipe.root, stdio: "inherit" })
  }
  const config = programBuildConfiguration(
    { ...recipe, sysroot: values.sysroot },
    { profile: true },
  )
  const out = values.out ?? join(root, ".build", wasm)
  compile(source, config, out)
  const route = findLinkedRoute(family, family)
  assert(route)
  verifyLinkedInventoryArtifacts([{ routeId: route.id, commandName: family, wasmPath: out }], {
    sdk: config.sdk,
  })
  if (raw) return
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const destination = join(dist, wasm)
  const receipt = await withPinnedProgramPreparation((prepare) =>
    stageProgram(out, destination, { ...guestVerification(route), sdk: config.sdk }, undefined, {
      prepare: prepare(family),
      emitReferences: false,
    }),
  )
  const stock = readFileSync(join(root, STOCK_CONFIGS[family].source))
  const archive = configArchive(family, stock)
  writeFileSync(join(dist, configFilename(family)), archive)
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    upstreamRevision: upstream.commit,
    archiveSha256: upstream.archive.sha256,
    rawBytes: receipt.input.bytes,
    strippedBytes: receipt.output.bytes,
    brotliBytes: statSync(destination + ".br").size,
    gzipBytes: statSync(destination + ".gz").size,
    configBytes: archive.byteLength,
  }
  writeFileSync(join(dist, "fastfetch.sizes.json"), JSON.stringify(sizes, null, 2) + "\n")
}
await build()
