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
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import {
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
import { FAMILY_STATIC_LIBRARIES, STATIC_LIBRARY } from "../../../tools/static-libraries.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { ensureStaticLibraries } from "../../static-libs/scripts/static-libs.ts"
import { cmakeOptions } from "./options.ts"
import { family, prepareSource, root, upstream } from "./source.ts"

const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
const programs = [
  { name: "bsdtar", target: "bsdtar" },
  { name: "unzip", target: "bsdunzip" },
]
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
  config: ReturnType<typeof wasiBuildConfiguration>,
  out: string,
  hydratedSysroot?: string,
) {
  const build = mkdtempSync(join(tmpdir(), "libarchive-"))
  try {
    const { flags, link } = await codecOptions(build, hydratedSysroot)
    const cFlags = config.cFlags.concat(cPathMap(source, family), cPathMap(build, "build"))
    const linker = config.cLinkFlags.concat(link, `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`)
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
      `-DREGEX_INCLUDE_DIR=${join(config.sysroot, "include", config.target)}`,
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
    ]) {
      assert(header.includes(`#define ${macro} 1`), `Missing codec: ${macro}`)
    }
    execFileSync("ninja", ["-C", build, "-j3"].concat(programs.map(({ target }) => target)), {
      stdio: "inherit",
    })
    mkdirSync(out, { recursive: true })
    for (const { name, target } of programs)
      copyFileSync(join(build, "bin", target), join(out, `${name}.wasm`))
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
  const config = wasiBuildConfiguration({ ...recipe, sysroot: values.sysroot }, { profile: true })
  const out = values.out ?? join(root, ".build")
  await compile(source, config, out, values.sysroot)
  const route = findLinkedRoute(family, "bsdtar")
  assert(route)
  const links = programs.map(({ name }) => ({
    routeId: route.id,
    commandName: name,
    wasmPath: join(out, `${name}.wasm`),
  }))
  verifyLinkedInventoryArtifacts(links, { sdk: config.sdk })
  if (raw) return
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const sizes = await withPinnedProgramPreparation((prepare) =>
    links.map(({ commandName, wasmPath }) => {
      const destination = join(dist, `${commandName}.wasm`)
      const { input, output } = stageProgram(
        wasmPath,
        destination,
        { ...guestVerification(route), sdk: config.sdk },
        undefined,
        { prepare: prepare(commandName), emitReferences: false },
      )
      return {
        program: commandName,
        rawBytes: input.bytes,
        strippedBytes: output.bytes,
        gzipBytes: statSync(destination + ".gz").size,
        brotliBytes: statSync(destination + ".br").size,
      }
    }),
  )
  const evidence = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    archiveSha256: upstream.archiveSha256,
    programs: sizes,
  }
  writeFileSync(join(dist, `${family}.sizes.json`), JSON.stringify(evidence, null, 2) + "\n")
}
await main()
