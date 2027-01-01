import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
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
import { withTerminfo } from "../../coreutils/scripts/build-clear.ts"
import { archive, prepareSource, root, upstream } from "./source.ts"

const family = FAMILY.LESS
const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
const programs = RELEASE_PROGRAMS[family]
const linkedRoute = findLinkedRoute(family, programs[0]!)
assert.ok(linkedRoute)
const route = linkedRoute
const PREPARE_ONLY = "--prepare-only"

const configure = ["--prefix=/usr", "--sysconfdir=/etc", "--with-regex=posix"]

/** Compiles the pager and the helper it calls for file names, both in `build`. */
function compile(source: string, build: string, env: NodeJS.ProcessEnv, args: string[]) {
  mkdirSync(build, { recursive: true })
  const options = { cwd: build, stdio: "inherit", env } as const
  execFileSync(join(source, "configure"), configure.concat(args), options)
  const defines = readFileSync(join(build, "defines.h"), "utf8")
  for (const feature of ["TERMINFO", "TERMIOS_FUNCS", "POSIX_REGCOMP", "POLL", "POPEN", "SYSTEM"]) {
    assert.ok(defines.includes(`#define HAVE_${feature} 1`), `configure failed to find ${feature}`)
  }
  execFileSync("make", ["-j2"].concat(programs), options)
}

async function native() {
  const source = await prepareSource()
  compile(source, join(root, ".build/native"), process.env, [])
}

/** Compiles both programs into `directory`, and checks what each one imports. */
async function buildRaw(directory: string, sysroot?: string) {
  const source = await prepareSource()
  if (sysroot === undefined) {
    const [command, args] = wasiSysrootCommand(recipe)
    execFileSync(command, args, { cwd: recipe.root, stdio: "inherit" })
  }
  const config = programBuildConfiguration({ ...recipe, sysroot }, { profile: true })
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
    const output = join(build, family)
    compile(source, output, env, [`--host=${config.target}`])
    mkdirSync(directory, { recursive: true })
    for (const program of programs) {
      copyFileSync(join(output, program), join(directory, `${program}.wasm`))
    }
  })
  const artifacts = programs.map((program) => ({
    routeId: route.id,
    commandName: program,
    wasmPath: join(directory, `${program}.wasm`),
  }))
  verifyLinkedInventoryArtifacts(artifacts, { sdk: config.sdk })
  return config.sdk
}

async function stage() {
  const raw = join(root, ".build")
  const sdk = await buildRaw(raw)
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const sizes = await withPinnedProgramPreparation((prepare) =>
    programs.map((program) => {
      const destination = join(dist, `${program}.wasm`)
      const receipt = stageProgram(
        join(raw, `${program}.wasm`),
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
    archiveSha256: archive.sha256,
    programs: sizes,
  }
  writeFileSync(join(dist, `${family}.sizes.json`), `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report))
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
