import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import {
  PROGRAM_MAX_MEMORY_BYTES,
  runtimeBuildInputs,
  stageProgram,
  wasiSysrootCommand,
} from "@waffle-os/runtime/tooling"
import { libtoolLinkFlags } from "../../../tools/libtool-flags.ts"
import {
  findLinkedRoute,
  guestVerification,
  verifyLinkedInventoryArtifacts,
} from "../../../tools/linked-artifacts.ts"
import { cPathMap } from "../../../tools/offline/build-paths.ts"
import { parseRawOnlyArgs } from "../../../tools/offline/raw-only-args.ts"
import { programBuildConfiguration } from "../../../tools/threads/program-stack.ts"
import { FAMILY, STRINGS_PROGRAM_ID } from "../../../tools/release-schema.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { prepareSource, root, upstream } from "./source.ts"

const MODE = { PREPARE: "--prepare-only", NATIVE: "--native" } as const
const JOBS = "-j2"
const WASI_HOST = "wasm32-unknown-wasi"

const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
const wasm = `${STRINGS_PROGRAM_ID}.wasm`

/** The same for the Linux build that the test's answers are recorded from. */
const OPTIONS = [
  "--prefix=/usr",
  // Files of this system are the default object format.
  `--target=${WASI_HOST}`,
  // The smallest 64-bit ELF target. With one, upstream adds its generic ELF readers for every other
  // machine, 32-bit and 64-bit, in both byte orders. `strings -d` needs no more than those.
  "--enable-targets=amdgcn-unknown-amdhsa",
  "--disable-shared",
  // Link-time optimization plugins are shared libraries.
  "--disable-plugins",
  // The messages are English only: no translations are installed.
  "--disable-nls",
  // Only debug sections can be compressed, and `strings -d` reads none.
  "--without-zstd",
  "--disable-gas",
  "--disable-gdb",
  "--disable-gprofng",
  "--disable-ld",
  "--disable-werror",
]

type Tools = Readonly<Record<string, string>>

/** Builds only what `strings` links, and returns the program. */
function compile(source: string, name: string, host: readonly string[], tools: Tools): string {
  const build = join(root, ".build", name)
  rmSync(build, { recursive: true, force: true })
  mkdirSync(build, { recursive: true })
  const run = (command: string, args: readonly string[]) =>
    execFileSync(command, args, {
      cwd: build,
      env: { ...process.env, ...tools },
      stdio: "inherit",
    })
  run(join(source, "configure"), OPTIONS.concat(host))
  // The manual isn't installed, so the build goes without Texinfo.
  run("make", [JOBS, "MAKEINFO=true", "all-bfd", "configure-binutils"])
  run("make", [JOBS, "-C", FAMILY.BINUTILS, STRINGS_PROGRAM_ID])
  return join(build, FAMILY.BINUTILS, STRINGS_PROGRAM_ID)
}

function compileWasi(source: string, config: ReturnType<typeof programBuildConfiguration>) {
  const tool = (name: string) => resolve(config.sdk, "bin", name)
  const target = `--target=${config.target} --sysroot=${config.sysroot}`
  const map = cPathMap(source, FAMILY.BINUTILS)
  return compile(source, "wasi", [`--host=${WASI_HOST}`], {
    CC: `${config.linker} ${target}`,
    // The build runs one program of its own on this machine, which writes the manual's source.
    CC_FOR_BUILD: "cc",
    CFLAGS_FOR_BUILD: "-O",
    LDFLAGS_FOR_BUILD: "",
    AR: tool("llvm-ar"),
    NM: tool("llvm-nm"),
    RANLIB: tool("llvm-ranlib"),
    CFLAGS: ["-Oz", map].concat(config.cFlags).join(" "),
    LDFLAGS: libtoolLinkFlags(config.cLinkFlags)
      .concat(`-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`)
      .join(" "),
  })
}

function linkedRoute() {
  const route = findLinkedRoute(FAMILY.BINUTILS, STRINGS_PROGRAM_ID)
  assert(route)
  return route
}

function buildRaw(source: string, out: string, sysroot?: string) {
  const config = programBuildConfiguration({ ...recipe, sysroot }, { profile: true })
  mkdirSync(dirname(out), { recursive: true })
  copyFileSync(compileWasi(source, config), out)
  verifyLinkedInventoryArtifacts([{ routeId: linkedRoute().id, wasmPath: out }], config)
  return config
}

async function stage(raw: string, sdk: string) {
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const destination = join(dist, wasm)
  const receipt = await withPinnedProgramPreparation((prepare) =>
    stageProgram(raw, destination, { ...guestVerification(linkedRoute()), sdk }, undefined, {
      prepare: prepare(STRINGS_PROGRAM_ID),
      emitReferences: false,
    }),
  )
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    archiveSha256: upstream.archiveSha256,
    rawBytes: receipt.input.bytes,
    strippedBytes: receipt.output.bytes,
    brotliBytes: statSync(`${destination}.br`).size,
    gzipBytes: statSync(`${destination}.gz`).size,
  }
  writeFileSync(join(dist, "strings.sizes.json"), `${JSON.stringify(sizes, null, 2)}\n`)
}

async function main(args: readonly string[]) {
  const offline = parseRawOnlyArgs(args)
  const [mode] = args
  const source = await prepareSource()
  if (mode === MODE.PREPARE) return
  if (mode === MODE.NATIVE) {
    console.log(compile(source, "native", [], { CFLAGS: "-O2" }))
    return
  }
  if (offline) {
    buildRaw(source, offline.outputPath, offline.sysroot)
    return
  }
  assert(mode === undefined, `Unknown option ${mode}`)
  const [command, sysrootArgs] = wasiSysrootCommand(recipe)
  execFileSync(command, sysrootArgs, { cwd: recipe.root, stdio: "inherit" })
  const raw = join(root, ".build", wasm)
  const { sdk } = buildRaw(source, raw)
  await stage(raw, sdk)
}

await main(process.argv.slice(2))
