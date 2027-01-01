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
import { parseArgs } from "node:util"
import {
  PROGRAM_MAX_MEMORY_BYTES,
  runtimeBuildInputs,
  stageProgram,
  wasiSysrootCommand,
  wasiTarget,
} from "@waffle-os/runtime/tooling"
import {
  findLinkedRoute,
  guestVerification,
  verifyLinkedInventoryArtifacts,
} from "../../../tools/linked-artifacts.ts"
import { cPathMap } from "../../../tools/offline/build-paths.ts"
import { programBuildConfiguration } from "../../../tools/threads/program-stack.ts"
import { FAMILY_STATIC_LIBRARIES, STATIC_LIBRARY } from "../../../tools/static-libraries.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { ensureStaticLibraries } from "../../static-libs/scripts/static-libs.ts"
import { cmakeOptions } from "./options.ts"
import { family, prepareSource, root, upstream } from "./source.ts"

const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
const program = "unzip"
const target = "bsdunzip"
const codecs = [
  [STATIC_LIBRARY.ZLIB, "ZLIB", "libz.a"],
  [STATIC_LIBRARY.BZIP2, "BZIP2", "libbz2.a"],
  [STATIC_LIBRARY.LIBLZMA, "LIBLZMA", "liblzma.a"],
  [STATIC_LIBRARY.ZSTD, "ZSTD", "libzstd.a"],
] as const
const mode = { raw: "raw-only", prepare: "prepare-only" } as const

async function codecOptions(build: string, hydratedSysroot?: string) {
  const offline = hydratedSysroot ? { hydratedSysroot, storeRoot: join(build, "store") } : {}
  const libraries = await ensureStaticLibraries(
    FAMILY_STATIC_LIBRARIES[family]!,
    wasiTarget,
    offline,
  )
  const emulations = new Set(Array.from(libraries.values()).flatMap((lib) => lib.wasiEmulations))
  const flags = codecs.flatMap(([name, key, archive]) => {
    const lib = libraries.get(name)
    assert(lib, name)
    const variable = name === STATIC_LIBRARY.BZIP2 ? "BZIP2_LIBRARY_RELEASE" : `${key}_LIBRARY`
    return [`-D${key}_INCLUDE_DIR=${lib.includeDir}`, `-D${variable}=${join(lib.libDir, archive)}`]
  })
  return { flags, link: Array.from(emulations, (name) => `-lwasi-emulated-${name}`) }
}

async function compile(
  source: string,
  config: ReturnType<typeof programBuildConfiguration>,
  out: string,
  hydratedSysroot?: string,
) {
  const build = mkdtempSync(join(tmpdir(), "libarchive-"))
  try {
    const { flags, link } = await codecOptions(build, hydratedSysroot)
    const cFlags = config.cFlags.concat(
      cPathMap(source, family),
      cPathMap(build, "build"),
      // CMake links its probes with the compiler flags too. There clang warns about the exception flags it has no use
      // for, and upstream's probe for iconv makes every warning an error.
      "-Wno-error=unused-command-line-argument",
    )
    const linker = config.cLinkFlags.concat(link, `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`)
    const headers = join(config.sysroot, "include", config.target)
    const options = [
      "-S",
      source,
      "-B",
      build,
      "-G",
      "Ninja",
      "-DCMAKE_SYSTEM_NAME=Generic",
      "-DCMAKE_SYSTEM_PROCESSOR=wasm32",
      `-DCMAKE_C_COMPILER=${config.linker}`,
      `-DCMAKE_C_COMPILER_TARGET=${config.target}`,
      `-DCMAKE_SYSROOT=${config.sysroot}`,
      `-DCMAKE_AR=${join(config.sdk, "bin/llvm-ar")}`,
      `-DCMAKE_RANLIB=${join(config.sdk, "bin/llvm-ranlib")}`,
      `-DCMAKE_C_FLAGS=${cFlags.join(" ")}`,
      `-DCMAKE_EXE_LINKER_FLAGS=${linker.join(" ")}`,
      `-DREGEX_INCLUDE_DIR=${headers}`,
      `-DICONV_INCLUDE_DIR=${headers}`,
      "-DENABLE_TEST=OFF",
    ].concat(cmakeOptions, flags)
    execFileSync("cmake", options, { stdio: "inherit" })
    const header = readFileSync(join(build, "config.h"), "utf8")
    for (const macro of [
      "HAVE_LIBZ",
      "HAVE_LIBBZ2",
      "HAVE_LIBLZMA",
      "HAVE_LIBZSTD",
      "HAVE_ZSTD_compressStream",
      "HAVE_ICONV",
    ]) {
      assert(header.includes(`#define ${macro} 1`), `Upstream's configuration lacks ${macro}`)
    }
    execFileSync("ninja", ["-C", build, "-j3", target], {
      stdio: "inherit",
    })
    mkdirSync(dirname(out), { recursive: true })
    copyFileSync(join(build, "bin", target), out)
  } finally {
    rmSync(build, { recursive: true, force: true })
  }
}

async function main() {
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
      !values[mode.prepare] &&
        values.sysroot?.trim() &&
        values.out?.trim() &&
        process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR?.trim(),
    )
  } else {
    assert(values.out === undefined && values.sysroot === undefined)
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
  const out = values.out ?? join(root, ".build", `${program}.wasm`)
  await compile(source, config, out, values.sysroot)
  const route = findLinkedRoute(family, program)
  assert(route)
  verifyLinkedInventoryArtifacts([{ routeId: route.id, wasmPath: out }], { sdk: config.sdk })
  if (raw) return
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const destination = join(dist, `${program}.wasm`)
  const { input, output } = await withPinnedProgramPreparation((prepare) =>
    stageProgram(out, destination, { ...guestVerification(route), sdk: config.sdk }, undefined, {
      prepare: prepare(program),
      emitReferences: false,
    }),
  )
  const evidence = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    archiveSha256: upstream.archiveSha256,
    program,
    rawBytes: input.bytes,
    strippedBytes: output.bytes,
    gzipBytes: statSync(destination + ".gz").size,
    brotliBytes: statSync(destination + ".br").size,
  }
  writeFileSync(join(dist, `${family}.sizes.json`), JSON.stringify(evidence, null, 2) + "\n")
}
await main()
