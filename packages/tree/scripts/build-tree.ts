import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import {
  PROGRAM_MAX_MEMORY_BYTES,
  runtimeBuildInputs,
  stageProgram,
  wasiBuildConfiguration,
  wasiSysrootCommand,
} from "@waffle-os/runtime/tooling"
import {
  findLinkedRoute,
  guestVerification,
  verifyLinkedInventoryArtifacts,
} from "../../../tools/linked-artifacts.ts"
import { cPathMap } from "../../../tools/offline/build-paths.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { prepareSource, root, upstream } from "./source.ts"

const family = FAMILY.TREE
const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
const wasm = "tree.wasm"
const mode = { native: "native", raw: "raw-only", prepare: "prepare-only" } as const
/** The Makefile's own language and define. */
const sourceFlags = ["-std=c11", "-D_FILE_OFFSET_BITS=64"]
/** tree walks folders by recursion, one level for each folder in a path of up to 4096 bytes. */
const STACK_BYTES = 1024 * 1024

/** The Makefile compiles every C file of the archive into one program. */
function cFiles(source: string) {
  const files = readdirSync(source).filter((name) => name.endsWith(".c"))
  return files.toSorted()
}

function compile(source: string, compiler: string, flags: readonly string[], out: string) {
  mkdirSync(dirname(out), { recursive: true })
  const args = sourceFlags.concat(flags, cFiles(source), ["-o", out])
  execFileSync(compiler, args, { cwd: source, stdio: "inherit" })
}

/**
 * The program that `tests/linux-recording.json` is recorded from. Without `__linux__` it has the
 * same options as the WASI build: no `--acl`, no `--selinux` and no JSON on descriptor 3.
 */
function compileNative(source: string) {
  compile(source, "cc", ["-O2", "-U__linux__"], join(root, ".build/native", family))
}

function compileWasi(
  source: string,
  config: ReturnType<typeof wasiBuildConfiguration>,
  out: string,
) {
  const flags = [
    `--target=${config.target}`,
    `--sysroot=${config.sysroot}`,
    "-Oz",
    "-DNDEBUG",
    // tree asks glibc's name for a 64-bit `off_t`. Otherwise it prints inode numbers as a 32-bit long.
    "-D__USE_FILE_OFFSET64",
    cPathMap(source, family),
    `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`,
    `-Wl,-z,stack-size=${STACK_BYTES}`,
  ].concat(config.cFlags, config.cLinkFlags)
  compile(source, config.linker, flags, out)
}

function parseOptions() {
  const { values } = parseArgs({
    options: {
      [mode.native]: { type: "boolean" },
      [mode.raw]: { type: "boolean" },
      [mode.prepare]: { type: "boolean" },
      sysroot: { type: "string" },
      out: { type: "string" },
    },
  })
  const modes = Object.values(mode).filter((name) => values[name])
  assert(modes.length <= 1, "Choose one mode")
  if (!values[mode.raw]) {
    assert(!values.sysroot && !values.out, "Only --raw-only accepts --sysroot and --out")
    return values
  }
  assert(values.sysroot?.trim() && values.out?.trim(), "--raw-only needs --sysroot and --out")
  assert(
    process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR?.trim(),
    "Set WAFFLE_UPSTREAM_ARCHIVE_DIR for --raw-only",
  )
  return values
}

async function stage(out: string, sdk: string, route: NonNullable<ReturnType<typeof findRoute>>) {
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const destination = join(dist, wasm)
  const receipt = await withPinnedProgramPreparation((prepare) =>
    stageProgram(out, destination, { ...guestVerification(route), sdk }, undefined, {
      prepare: prepare(family),
      emitReferences: false,
    }),
  )
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    upstreamRevision: upstream.commit,
    archiveSha256: upstream.archive.sha256,
    rawBytes: receipt.input.bytes,
    strippedBytes: receipt.output.bytes,
    brotliBytes: statSync(destination + ".br").size,
    gzipBytes: statSync(destination + ".gz").size,
  }
  writeFileSync(join(dist, "tree.sizes.json"), JSON.stringify(sizes, null, 2) + "\n")
}

const findRoute = () => findLinkedRoute(family, family)

async function build() {
  const values = parseOptions()
  const source = await prepareSource()
  if (values[mode.prepare]) return
  if (values[mode.native]) return compileNative(source)
  const raw = values[mode.raw]
  if (!raw) {
    const [command, args] = wasiSysrootCommand(recipe)
    execFileSync(command, args, { cwd: recipe.root, stdio: "inherit" })
  }
  const config = wasiBuildConfiguration({ ...recipe, sysroot: values.sysroot }, { profile: true })
  const out = resolve(values.out ?? join(root, ".build", wasm))
  compileWasi(source, config, out)
  const route = findRoute()
  assert(route)
  verifyLinkedInventoryArtifacts([{ routeId: route.id, commandName: family, wasmPath: out }], {
    sdk: config.sdk,
  })
  if (!raw) await stage(out, config.sdk, route)
}
await build()
