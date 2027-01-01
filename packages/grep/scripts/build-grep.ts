import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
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
import { pin, prepareSource, root, upstream } from "./source.ts"

const family = FAMILY.GREP
const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
const wasm = `${family}.wasm`
const PREPARE_ONLY = "--prepare-only"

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
      ...wasiBuildEnvironment(recipe, `.build/${family}`, { profile: true }),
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
    const pcre = join(build, "pcre2")
    mkdirSync(pcre)
    const host = [`--host=${config.target}`, "--disable-dependency-tracking"]
    const library = { ...options, cwd: pcre }
    execFileSync(
      join(source, "pcre2/configure"),
      host.concat([
        "--disable-shared",
        "--enable-static",
        "--enable-unicode",
        "--disable-jit",
        "--enable-pcre2-8",
        "--disable-pcre2-16",
        "--disable-pcre2-32",
      ]),
      library,
    )
    // Configure links test executables with the SDK flags. The archive must omit the process startup object.
    execFileSync("make", ["-j2", "LDFLAGS=", "libpcre2-8.la"], library)
    // Require the link check to succeed even when the build host has its own PCRE2.
    execFileSync(
      join(source, "grep/configure"),
      host.concat([
        "--disable-nls",
        "--with-included-regex",
        "--enable-perl-regexp",
        // Gnulib assumes this for musl, but the WASI target triple omits the libc name.
        // grep uses POSIX wildcards, including for directory exclusions.
        "gl_cv_func_fnmatch_posix=yes",
        `PCRE_CFLAGS=-I${pcre}/src`,
        `PCRE_LIBS=${pcre}/.libs/libpcre2-8.a`,
      ]),
      options,
    )
    execFileSync("make", ["-C", "lib", "-j2"], options)
    execFileSync("make", ["-C", "src", "-j2", "grep"], options)
    mkdirSync(dirname(out), { recursive: true })
    copyFileSync(join(build, "src/grep"), out)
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
  const config = programBuildConfiguration({ ...recipe, sysroot }, { profile: true })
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
    upstreamVersion: upstream.grep.version,
    sourceSha256: pin,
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
