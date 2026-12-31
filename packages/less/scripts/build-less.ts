import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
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
import { parseRawOnlyArgs } from "../../../tools/offline/raw-only-args.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { withTerminfo } from "../../coreutils/scripts/build-clear.ts"
import { archive, prepareSource, root, upstream } from "./source.ts"

const family = FAMILY.LESS
const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
const wasm = `${family}.wasm`
const PREPARE_ONLY = "--prepare-only"

const configure = ["--prefix=/usr", "--sysconfdir=/etc", "--with-regex=posix"]

function compile(
  source: string,
  build: string,
  out: string,
  env: NodeJS.ProcessEnv,
  args: string[],
) {
  mkdirSync(build, { recursive: true })
  const options = { cwd: build, stdio: "inherit", env } as const
  execFileSync(join(source, "configure"), configure.concat(args), options)
  const defines = readFileSync(join(build, "defines.h"), "utf8")
  for (const feature of ["TERMINFO", "TERMIOS_FUNCS", "POSIX_REGCOMP", "POLL", "POPEN", "SYSTEM"]) {
    assert.ok(defines.includes(`#define HAVE_${feature} 1`), `configure failed to find ${feature}`)
  }
  execFileSync("make", ["-j2", family], options)
  mkdirSync(dirname(out), { recursive: true })
  if (out !== join(build, family)) copyFileSync(join(build, family), out)
}

async function native() {
  const source = await prepareSource()
  const build = join(root, ".build/native")
  compile(source, build, join(build, family), process.env, [])
}

/** Compiles the program, and checks what it imports. */
async function buildRaw(out: string, sysroot?: string) {
  const source = await prepareSource()
  if (sysroot === undefined) {
    const [command, args] = wasiSysrootCommand(recipe)
    execFileSync(command, args, { cwd: recipe.root, stdio: "inherit" })
  }
  const config = wasiBuildConfiguration({ ...recipe, sysroot }, { profile: true })
  await withTerminfo(config, ({ build }) => {
    const target = [`--target=${config.target}`, `--sysroot=${config.sysroot}`]
    const env = {
      ...process.env,
      CC: config.linker,
      CPPFLAGS: "-I../include",
      CFLAGS: target
        .concat("-Oz", config.cFlags, cPathMap(source, family), cPathMap(build, "build"))
        .join(" "),
      LDFLAGS: target
        .concat("-L../lib", config.cLinkFlags, `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`)
        .join(" "),
    }
    compile(source, join(build, family), out, env, [`--host=${config.target}`])
  })
  const route = findLinkedRoute(family, family)
  assert.ok(route)
  verifyLinkedInventoryArtifacts([{ routeId: route.id, commandName: family, wasmPath: out }], {
    sdk: config.sdk,
  })
  return { route, sdk: config.sdk }
}

async function stage() {
  const raw = join(root, ".build", wasm)
  const { route, sdk } = await buildRaw(raw)
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const destination = join(dist, wasm)
  const receipt = await withPinnedProgramPreparation((prepare) =>
    stageProgram(raw, destination, { ...guestVerification(route), sdk }, undefined, {
      prepare: prepare(family),
      emitReferences: false,
    }),
  )
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    archiveSha256: archive.sha256,
    rawBytes: receipt.input.bytes,
    strippedBytes: receipt.output.bytes,
    brotliBytes: statSync(`${destination}.br`).size,
    gzipBytes: statSync(`${destination}.gz`).size,
  }
  writeFileSync(join(dist, `${family}.sizes.json`), `${JSON.stringify(sizes, null, 2)}\n`)
  console.log(JSON.stringify(sizes))
}

async function main(args: readonly string[]) {
  if (args.length === 1 && args[0] === "--native") return native()
  if (args.length === 1 && args[0] === PREPARE_ONLY) return prepareSource()
  const raw = parseRawOnlyArgs(args)
  if (!raw) {
    assert.equal(args.length, 0, `Unknown argument: ${args[0]}`)
    return stage()
  }
  assert.ok(raw.sysroot, "--raw-only needs --sysroot")
  assert.ok(process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR?.trim(), "Set WAFFLE_UPSTREAM_ARCHIVE_DIR")
  await buildRaw(raw.outputPath, raw.sysroot)
}

await main(process.argv.slice(2))
