import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import {
  ForkProfileMode,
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
import { archive, prepareSource, root, upstream } from "./source.ts"

const family = FAMILY.GAWK
const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
// Gawk uses fork for child pipes and getaddrinfo for /inet coprocesses.
const profile = { profile: true, forkProfile: ForkProfileMode.Continuation, sockets: true } as const
const wasm = `${family}.wasm`
const PREPARE_ONLY = "--prepare-only"

function compile(source: string, config: ReturnType<typeof wasiBuildConfiguration>, out: string) {
  const build = mkdtempSync(join(tmpdir(), `${family}-`))
  const target = [`--target=${config.target}`, `--sysroot=${config.sysroot}`]
  const maps = [cPathMap(source, family), cPathMap(build, "build")]
  const options = {
    cwd: build,
    stdio: "inherit",
    env: {
      ...process.env,
      AR: join(config.sdk, "bin/llvm-ar"),
      RANLIB: join(config.sdk, "bin/llvm-ranlib"),
      CC: config.linker,
      // Both printf probes default to no when cross-compiling. Musl supports both formats.
      CPPFLAGS: "-DPRINTF_HAS_A_FORMAT=1 -DPRINTF_HAS_F_FORMAT=1",
      // Preserve the round-trip range check in printf.c before formatting oversized integers.
      CFLAGS: target
        .concat("-Oz", "-fno-strict-float-cast-overflow", config.cFlags, maps)
        .join(" "),
      // The upstream Makefile repeats LDFLAGS three times. Link each profile object once.
      LIBS: config.cLinkFlags.concat(`-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`).join(" "),
    },
  } as const
  try {
    execFileSync(
      join(source, "configure"),
      [
        `--host=${config.target}`,
        "--disable-dependency-tracking",
        "--disable-extensions",
        "--disable-mpfr",
        "--disable-nls",
        "--disable-pma",
        "--without-readline",
        // The cross probe guesses int. Waffle declares getgroups(int, gid_t[]).
        "ac_cv_type_getgroups=gid_t",
      ],
      options,
    )
    execFileSync("make", ["-C", "support", "-j2"], options)
    execFileSync("make", ["-j2", family], options)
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
  const config = wasiBuildConfiguration({ ...recipe, sysroot }, profile)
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
