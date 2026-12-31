import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { parseArgs, promisify } from "node:util"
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
import { sharedDefinitions, wasiDefinitions } from "./options.ts"
import { prepareSource, recipeRoot, root, sourceFiles, upstream } from "./source.ts"

const family = FAMILY.SQLITE3
const recipe = { root: recipeRoot, waffle: runtimeBuildInputs().root }
const wasm = "sqlite3.wasm"
const mode = { raw: "raw-only", prepare: "prepare-only", native: "native" } as const
/** SQLite nests its own calls as deep as an expression, and the linker's default is 64 KiB. */
const STACK_BYTES = 1024 * 1024

/** `.timer` calls `getrusage`, which the C library offers only with this option. It counts the time that passes. */
const CLOCKS = {
  define: "-D_WASI_EMULATED_PROCESS_CLOCKS",
  library: "-lwasi-emulated-process-clocks",
} as const

interface Flags {
  readonly target?: readonly string[]
  readonly compile: readonly string[]
  readonly link: readonly string[]
}

async function run(command: string, args: readonly string[]) {
  const { stderr } = await promisify(execFile)(command, args)
  process.stderr.write(stderr)
}

/** The two files side by side, because the compiler takes long for each. */
async function compile(compiler: string, flags: Flags, source: string, out: string) {
  const { target = [] } = flags
  const work = mkdtempSync(join(tmpdir(), "sqlite3-"))
  const objects = sourceFiles.map((file) => join(work, `${file}.o`))
  try {
    await Promise.all(
      sourceFiles.map((file, index) =>
        run(
          compiler,
          target.concat(flags.compile, "-c", join(source, file), "-o", objects[index]!),
        ),
      ),
    )
    mkdirSync(dirname(out), { recursive: true })
    await run(compiler, target.concat(objects, flags.link, "-o", out))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** The program that the cases are recorded with. Its speed doesn't matter. */
async function compileNative(source: string) {
  const out = join(root, ".build/native/sqlite3")
  const flags = { compile: ["-O1", "-DNDEBUG"].concat(sharedDefinitions), link: ["-lm"] }
  await compile("cc", flags, source, out)
  console.log(out)
}

function compileWasi(
  source: string,
  config: ReturnType<typeof wasiBuildConfiguration>,
  out: string,
) {
  const flags = {
    target: [`--target=${config.target}`, `--sysroot=${config.sysroot}`],
    compile: ["-Oz", "-DNDEBUG", CLOCKS.define, cPathMap(source, "sqlite")].concat(
      wasiDefinitions,
      config.cFlags,
    ),
    link: [
      `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`,
      `-Wl,-z,stack-size=${STACK_BYTES}`,
      CLOCKS.library,
    ].concat(config.cLinkFlags),
  }
  return compile(config.linker, flags, source, out)
}

function readArguments() {
  const { values } = parseArgs({
    options: {
      [mode.raw]: { type: "boolean" },
      [mode.prepare]: { type: "boolean" },
      [mode.native]: { type: "boolean" },
      sysroot: { type: "string" },
      out: { type: "string" },
    },
  })
  const modes = Object.values(mode).filter((name) => values[name])
  assert(modes.length <= 1, `Choose one of ${modes.join(", ")}`)
  const { sysroot, out } = values
  if (values[mode.raw]) {
    assert(sysroot?.trim() && out?.trim(), "--raw-only needs --sysroot and --out")
    assert(
      process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR?.trim(),
      "Set WAFFLE_UPSTREAM_ARCHIVE_DIR for --raw-only",
    )
  } else {
    assert(
      sysroot === undefined && out === undefined,
      "Only --raw-only accepts --sysroot and --out",
    )
  }
  return { only: modes[0], sysroot, out }
}

async function build() {
  const { only, sysroot, out = join(root, ".build", wasm) } = readArguments()
  const source = await prepareSource()
  if (only === mode.prepare) return
  if (only === mode.native) return compileNative(source)
  if (only === undefined) {
    const [cmd, args] = wasiSysrootCommand(recipe)
    execFileSync(cmd, args, { cwd: recipe.root, stdio: "inherit" })
  }
  const config = wasiBuildConfiguration({ ...recipe, sysroot }, { profile: true, locks: true })
  await compileWasi(source, config, out)
  const route = findLinkedRoute(family, family)
  assert(route)
  verifyLinkedInventoryArtifacts([{ routeId: route.id, commandName: family, wasmPath: out }], {
    sdk: config.sdk,
  })
  if (only === mode.raw) return
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const destination = join(dist, wasm)
  const receipt = await withPinnedProgramPreparation((prepare) =>
    stageProgram(out, destination, { ...guestVerification(route), sdk: config.sdk }, undefined, {
      prepare: prepare(family),
      emitReferences: false,
    }),
  )
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    archiveSha256: upstream.archiveSha256,
    rawBytes: receipt.input.bytes,
    strippedBytes: receipt.output.bytes,
    brotliBytes: statSync(destination + ".br").size,
    gzipBytes: statSync(destination + ".gz").size,
  }
  writeFileSync(join(dist, "sqlite3.sizes.json"), JSON.stringify(sizes, null, 2) + "\n")
}
await build()
