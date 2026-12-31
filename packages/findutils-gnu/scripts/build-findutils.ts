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
import { join, resolve } from "node:path"
import {
  ForkProfileMode,
  PROGRAM_MAX_MEMORY_BYTES,
  runtimeBuildInputs,
  stageProgram,
  VerificationMode,
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiBuildEnvironment,
  wasiTarget,
} from "@waffle-os/runtime/tooling"
import { cPathMap } from "../../../tools/offline/build-paths.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { archive, prepareSource, root, upstream } from "./source.ts"

const PROGRAMS = ["find", "xargs"] as const
const family = FAMILY.FINDUTILS
const recipe = { root: resolve(root, "../.."), waffle: runtimeBuildInputs().root }
/** Both start their commands with `fork`. */
const profile = { profile: true, forkProfile: ForkProfileMode.Continuation } as const
const raw = join(root, ".build")

/** The programs that Linux answers were recorded with have the same options. */
const CONFIGURE_OPTIONS = [
  "--disable-dependency-tracking",
  "--disable-nls",
  "--without-selinux",
  "--with-included-regex",
]

/**
 * Configure can't run its checks in a cross build and guesses that these fail. Run on Waffle, each of them passes, so
 * the programs use the C library's functions and not Gnulib's replacements, some of which open every folder twice.
 */
const PASSED_CHECKS = [
  "ac_cv_func_getgroups_works",
  "ac_cv_func_malloc_0_nonnull",
  "am_cv_func_working_getline",
  "gl_cv_func_access_slash_works",
  "gl_cv_func_fdopendir_works",
  "gl_cv_func_fflush_stdin",
  "gl_cv_func_fopen_mode_e",
  "gl_cv_func_fopen_mode_x",
  "gl_cv_func_getcwd_null",
  "gl_cv_func_getcwd_path_max",
  "gl_cv_func_localeconv_works",
  "gl_cv_func_lstat_dereferences_slashed_symlink",
  "gl_cv_func_mbrtoc32_C_locale_sans_EILSEQ",
  "gl_cv_func_mbrtoc32_utf8_locale_works",
  "gl_cv_func_mbrtowc_C_locale_sans_EILSEQ",
  "gl_cv_func_memchr_works",
  "gl_cv_func_mkdir_trailing_dot_works",
  "gl_cv_func_mkdir_trailing_slash_works",
  "gl_cv_func_mkfifo_works",
  "gl_cv_func_readlink_trailing_slash",
  "gl_cv_func_realloc_0_nonnull",
  "gl_cv_func_realpath_works",
  "gl_cv_func_rmdir_works",
  "gl_cv_func_setenv_works",
  "gl_cv_func_signbit",
  "gl_cv_func_signbit_builtins",
  "gl_cv_func_snprintf_retval_c99",
  "gl_cv_func_snprintf_truncation_c99",
  "gl_cv_func_stat_file_slash",
  "gl_cv_func_strerror_0_works",
  "gl_cv_func_strtod_works",
  "gl_cv_func_svid_putenv",
  "gl_cv_func_symlink_works",
  "gl_cv_func_symlinkat_works",
  "gl_cv_func_ungetc_works",
  "gl_cv_func_unlink_honors_slashes",
  "gl_cv_func_unsetenv_works",
  "gl_cv_func_usleep_works",
  "gl_cv_func_wcwidth_works",
  "gl_cv_func_working_getdelim",
  "gl_cv_func_working_mktime",
]

/**
 * There is no list of mounted file systems to read, and Gnulib does not compile without a way to read one. Without this
 * define its list is empty, and find says "Cannot read mounted file system list" where it needs it: -fstype and %F.
 */
const NO_MOUNT_LIST = "#define MOUNTED_NOT_PORTED 1\n"

/**
 * Gnulib asks musl for the name of a locale with `NL_LOCALE_NAME`, and takes a C library for musl only on Linux. The C
 * library here is musl and has it, so this one file is compiled as there.
 */
const LOCALE_NAMES = "--eval=libgnulib_a-getlocalename_l-unsafe.o: private CPPFLAGS += -D__linux__"

function allowNoMountList(header: string) {
  const text = readFileSync(header, "utf8")
  if (!text.includes(NO_MOUNT_LIST)) throw new Error("configure found a list of mounts: use it")
  writeFileSync(header, text.replace(NO_MOUNT_LIST, ""))
}

function compile(source: string, config: ReturnType<typeof wasiBuildConfiguration>, out: string) {
  const build = mkdtempSync(join(tmpdir(), `${family}-`))
  const target = [`--target=${config.target}`, `--sysroot=${config.sysroot}`]
  const maps = [cPathMap(source, family), cPathMap(build, "build")]
  const options = {
    cwd: build,
    stdio: "inherit",
    env: {
      ...wasiBuildEnvironment(recipe, `.build/${family}`, profile),
      CC: config.linker,
      CFLAGS: target.concat("-Oz", config.cFlags, maps).join(" "),
      LDFLAGS: target
        .concat(config.cLinkFlags, `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`)
        .join(" "),
    },
  } as const
  try {
    execFileSync(
      join(source, "configure"),
      [`--host=${config.target}`].concat(CONFIGURE_OPTIONS, [
        // The C library has it, but its stdlib.h does not declare it. findutils brings its own.
        "ac_cv_func_qsort_r=no",
        // Gnulib chooses this on every musl Linux. Only FNM_EXTMATCH is missing, and find doesn't use it.
        "gl_cv_func_fnmatch_gnu=yes",
        ...PASSED_CHECKS.map((check) => `${check}=yes`),
      ]),
      options,
    )
    allowNoMountList(join(build, "config.h"))
    execFileSync("make", ["-C", "gl", "-j2", LOCALE_NAMES], options)
    execFileSync("make", ["-C", "lib", "-j2"], options)
    mkdirSync(out, { recursive: true })
    for (const program of PROGRAMS) {
      execFileSync("make", ["-C", program, "-j2", program], options)
      copyFileSync(join(build, program, program), join(out, `${program}.wasm`))
    }
  } finally {
    rmSync(build, { recursive: true, force: true })
  }
}

async function main() {
  const source = await prepareSource()
  const config = wasiBuildConfiguration(recipe, profile)
  compile(source, config, raw)
  const verification = {
    sdk: config.sdk,
    profile: VerificationMode.Shared,
    target: wasiTarget,
    forkProfile: ForkProfileMode.Continuation,
  }
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const programs = await withPinnedProgramPreparation((prepare) =>
    PROGRAMS.map((program) => {
      const guest = join(raw, `${program}.wasm`)
      verifyWasiGuest(guest, verification)
      const destination = join(dist, `${program}.wasm`)
      const { input, output } = stageProgram(guest, destination, verification, undefined, {
        prepare: prepare(program),
        emitReferences: false,
      })
      return {
        program,
        rawBytes: input.bytes,
        strippedBytes: output.bytes,
        gzipBytes: statSync(`${destination}.gz`).size,
        brotliBytes: statSync(`${destination}.br`).size,
      }
    }),
  )
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    archiveSha256: archive.sha256,
    programs,
  }
  writeFileSync(join(dist, `${family}.sizes.json`), `${JSON.stringify(sizes, null, 2)}\n`)
  console.log(JSON.stringify(sizes))
}

await main()
