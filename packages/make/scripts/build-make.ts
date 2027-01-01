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
import {
  PROGRAM_MAX_MEMORY_BYTES,
  runtimeBuildInputs,
  stageProgram,
  wasiBuildEnvironment,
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
import { FAMILY } from "../../../tools/release-schema.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { archive, prepareSource, root, upstream } from "./source.ts"

const family = FAMILY.MAKE
const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
const wasm = `${family}.wasm`
const PREPARE_ONLY = "--prepare-only"
// --output-sync locks its output with fcntl. Without the lock object libc refuses every lock.
const linkOptions = { profile: true, locks: true } as const

function compile(
  source: string,
  config: ReturnType<typeof programBuildConfiguration>,
  out: string,
) {
  const build = mkdtempSync(join(tmpdir(), `${family}-`))
  const target = [`--target=${config.target}`, `--sysroot=${config.sysroot}`]
  const maps = [cPathMap(source, family), cPathMap(build, "build")]
  const options = {
    cwd: build,
    stdio: "inherit",
    env: {
      ...wasiBuildEnvironment(recipe, `.build/${family}`, linkOptions),
      CC: config.linker,
      AR: join(config.sdk, "bin/llvm-ar"),
      RANLIB: join(config.sdk, "bin/llvm-ranlib"),
      CFLAGS: target.concat("-Oz", config.cFlags, maps).join(" "),
      LDFLAGS: target
        .concat(config.cLinkFlags, `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`)
        .join(" "),
    },
  } as const
  try {
    execFileSync(
      join(source, "configure"),
      [
        `--host=${config.target}`,
        "--disable-dependency-tracking",
        "--prefix=/usr",
        "--without-guile",
        "--disable-load",
        "--disable-nls",
        // Waffle returns the child's exec error from spawn. Configure can't run its ENOENT probe.
        "make_cv_synchronous_posix_spawn=yes",
      ],
      options,
    )
    const header = readFileSync(join(build, "src/config.h"), "utf8")
    assert.match(header, /^#define USE_POSIX_SPAWN 1$/m)
    assert.match(header, /^#define MAKE_JOBSERVER 1$/m)
    // The top-level program target needs the generated glob headers and libgnu.a first.
    execFileSync("make", ["-C", "lib", "-j2"], options)
    // GNU make takes envp as a third argument to main. Configure's test programs do not.
    const startup = join(config.sysroot, "lib", config.target, "waffle-main-envp.o")
    execFileSync("make", ["-j2", family, `LDFLAGS=${options.env.LDFLAGS} ${startup}`], options)
    mkdirSync(dirname(out), { recursive: true })
    copyFileSync(join(build, family), out)
  } finally {
    rmSync(build, { recursive: true, force: true })
  }
}

/** Compiles the program, and checks what it imports. */
async function buildRaw(out: string, sysroot?: string) {
  const source = await prepareSource()
  if (sysroot === undefined) {
    const [command, args] = wasiSysrootCommand(recipe)
    execFileSync(command, args, { cwd: recipe.root, stdio: "inherit" })
  }
  const config = programBuildConfiguration({ ...recipe, sysroot }, linkOptions)
  compile(source, config, out)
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
