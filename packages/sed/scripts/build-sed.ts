import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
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
import { FAMILY } from "../../../tools/release-schema.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { archive, prepareSource, root, upstream } from "./source.ts"

const family = FAMILY.SED
const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
const wasm = `${family}.wasm`
const PREPARE_ONLY = "--prepare-only"

// gnulib cannot identify musl from the WASI triple. These tests passed in the
// WASI command runner or, for descriptor inheritance, select and readlink, in
// the full runtime. In particular, use libc for getdelim and rename.
const PASSED_CHECKS = [
  "ac_cv_func_malloc_0_nonnull",
  "ac_cv_func_realloc_0_nonnull",
  "gl_cv_func_fcntl_f_dupfd_cloexec",
  "gl_cv_func_fflush_stdin",
  "gl_cv_func_fopen_mode_e",
  "gl_cv_func_fopen_mode_x",
  "gl_cv_func_getcwd_null",
  "gl_cv_func_link_works",
  "gl_cv_func_lstat_dereferences_slashed_symlink",
  "gl_cv_func_mbrtowc_C_locale_sans_EILSEQ",
  "gl_cv_func_memchr_works",
  "gl_cv_func_mkdir_trailing_dot_works",
  "gl_cv_func_mkdir_trailing_slash_works",
  "gl_cv_func_pselect_detects_ebadf",
  "gl_cv_func_readlink_trailing_slash",
  "gl_cv_func_readlink_truncate",
  "gl_cv_func_realpath_works",
  "gl_cv_func_rename_dest_works",
  "gl_cv_func_rename_link_works",
  "gl_cv_func_rename_slash_dst_works",
  "gl_cv_func_rename_slash_src_works",
  "gl_cv_func_rmdir_works",
  "gl_cv_func_select_detects_ebadf",
  "gl_cv_func_setenv_works",
  "gl_cv_func_stat_file_slash",
  "gl_cv_func_strerror_0_works",
  "gl_cv_func_svid_putenv",
  "gl_cv_func_symlink_works",
  "gl_cv_func_ungetc_works",
  "gl_cv_func_unsetenv_works",
  "gl_cv_func_working_getdelim",
  "gl_cv_func_working_strerror",
  "sed_cv_fopen_rt",
]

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
      ...process.env,
      CC: config.linker,
      AR: join(config.sdk, "bin/llvm-ar"),
      RANLIB: join(config.sdk, "bin/llvm-ranlib"),
      CFLAGS: target.concat("-O2", config.cFlags, maps).join(" "),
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
        "--disable-nls",
        "--disable-acl",
        "--without-selinux",
        "--with-included-regex",
      ].concat(PASSED_CHECKS.map((name) => `${name}=yes`)),
      options,
    )
    execFileSync("make", ["-j2", "sed/sed"], options)
    mkdirSync(dirname(out), { recursive: true })
    copyFileSync(join(build, "sed/sed"), out)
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
