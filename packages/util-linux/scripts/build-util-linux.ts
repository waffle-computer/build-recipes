import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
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
import { parseRawOnlyArgs } from "../../../tools/offline/raw-only-args.ts"
import { programBuildConfiguration } from "../../../tools/threads/program-stack.ts"
import { FAMILY, RELEASE_PROGRAMS } from "../../../tools/release-schema.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { prepareSource, root, upstream } from "./source.ts"

const family = FAMILY.UTIL_LINUX
const programs = RELEASE_PROGRAMS[family]
const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
const buildDirectory = join(root, ".build")
const linkedRoute = findLinkedRoute(family, programs[0]!)
assert.ok(linkedRoute)
const route = linkedRoute
type WasiConfiguration = ReturnType<typeof programBuildConfiguration>

/**
 * Upstream has no switches for `column` and `rev`, so Make gets their names. Everything that
 * `configure` would take from the build machine is off. The two use only ncurses of it: without it
 * `column` can't tell that a terminal has colors, and prints them only with `--color=always`.
 */
const configureOptions = [
  "--disable-asciidoc",
  "--disable-bash-completion",
  "--disable-nls",
  "--disable-poman",
  "--disable-shared",
].concat(
  [
    "btrfs",
    "cap-ng",
    "econf",
    "libmagic",
    "libz",
    "ncurses",
    "ncursesw",
    "python",
    "readline",
    "systemd",
    "tinfo",
    "udev",
    "user",
    "util",
  ].map((library) => `--without-${library}`),
)

/**
 * The objects that the two programs use of upstream's libraries. Make would compile all of them, and
 * the disk helpers in `libcommon` need `ENOTBLK`, which wasi-libc doesn't have. What is left out of
 * `libsmartcols` are its filter expressions with their Bison parser.
 */
const libraryObjects = {
  am_libcommon_la_OBJECTS: [
    "buffer",
    "color-names",
    "debug",
    "jsonwrt",
    "mbsalign",
    "strutils",
    "strv",
    "ttyutils",
  ].map((name) => `lib/libcommon_la-${name}.lo`),
  am_libsmartcols_la_OBJECTS: [
    "calculate",
    "cell",
    "column",
    "grouping",
    "init",
    "iter",
    "line",
    "print",
    "print-api",
    "symbols",
    "table",
    "version",
    "walk",
  ].map((name) => `libsmartcols/src/la-${name}.lo`),
}

interface Toolchain {
  readonly options: readonly string[]
  readonly env: (source: string, build: string) => Readonly<Record<string, string>>
}

const nativeToolchain: Toolchain = { options: [], env: () => ({}) }

function wasiToolchain(config: WasiConfiguration): Toolchain {
  const target = `--target=${config.target} --sysroot=${config.sysroot}`
  // Libtool would pack an object into its libraries, so the linker alone gets to see it.
  const linkFlags = config.cLinkFlags.map((flag) => (flag.endsWith(".o") ? `-Wl,${flag}` : flag))
  return {
    options: [`--host=${config.target}`],
    env: (source, build) => ({
      CC: `${config.linker} ${target}`,
      AR: join(config.sdk, "bin/llvm-ar"),
      RANLIB: join(config.sdk, "bin/llvm-ranlib"),
      CFLAGS: ["-Oz", cPathMap(source, family), cPathMap(build, "build")]
        .concat(config.cFlags)
        .join(" "),
      LDFLAGS: [`-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`].concat(linkFlags).join(" "),
    }),
  }
}

/** Compiles both programs and hands each one's path to `keep`. */
function compile(
  source: string,
  toolchain: Toolchain,
  keep: (program: string, path: string) => void,
) {
  const build = mkdtempSync(join(tmpdir(), "util-linux-"))
  try {
    const env = { ...process.env, ...toolchain.env(source, build) }
    const options = { cwd: build, env, stdio: "inherit" } as const
    execFileSync(join(source, "configure"), configureOptions.concat(toolchain.options), options)
    const objects = Object.entries(libraryObjects).map(
      ([name, files]) => `${name}=${files.join(" ")}`,
    )
    execFileSync("make", ["-j3"].concat(objects, programs), options)
    for (const program of programs) keep(program, join(build, program))
  } finally {
    rmSync(build, { recursive: true, force: true })
  }
}

function buildNative(source: string) {
  const directory = join(buildDirectory, "native")
  mkdirSync(directory, { recursive: true })
  compile(source, nativeToolchain, (program, path) => copyFileSync(path, join(directory, program)))
}

function buildRaw(source: string, config: WasiConfiguration, directory: string) {
  mkdirSync(directory, { recursive: true })
  compile(source, wasiToolchain(config), (program, path) => {
    const wasmPath = join(directory, `${program}.wasm`)
    copyFileSync(path, wasmPath)
    verifyLinkedInventoryArtifacts([{ routeId: route.id, commandName: program, wasmPath }], {
      sdk: config.sdk,
    })
  })
}

async function stage(sdk: string) {
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const sizes = await withPinnedProgramPreparation((prepare) =>
    programs.map((program) => {
      const destination = join(dist, `${program}.wasm`)
      const receipt = stageProgram(
        join(buildDirectory, `${program}.wasm`),
        destination,
        { ...guestVerification(route), sdk },
        undefined,
        { prepare: prepare(program), emitReferences: false },
      )
      return {
        program,
        rawBytes: receipt.input.bytes,
        strippedBytes: receipt.output.bytes,
        gzipBytes: statSync(`${destination}.gz`).size,
        brotliBytes: statSync(`${destination}.br`).size,
      }
    }),
  )
  const report = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    archiveSha256: upstream.archive.sha256,
    programs: sizes,
  }
  writeFileSync(join(dist, `${family}.sizes.json`), `${JSON.stringify(report, null, 2)}\n`)
}

async function build() {
  const raw = parseRawOnlyArgs(process.argv.slice(2))
  const source = await prepareSource()
  if (raw) {
    const config = programBuildConfiguration({ ...recipe, sysroot: raw.sysroot }, { profile: true })
    buildRaw(source, config, raw.outputPath)
    return
  }
  const { values } = parseArgs({
    options: { native: { type: "boolean" }, "prepare-only": { type: "boolean" } },
  })
  if (values["prepare-only"]) return
  if (values.native) {
    buildNative(source)
    return
  }
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: recipe.root, stdio: "inherit" })
  const config = programBuildConfiguration(recipe, { profile: true })
  buildRaw(source, config, buildDirectory)
  await stage(config.sdk)
}
await build()
