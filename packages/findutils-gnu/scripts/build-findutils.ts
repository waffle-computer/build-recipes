import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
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
 * Gnulib asks musl for the name of a locale with `NL_LOCALE_NAME`, and takes a C library for musl only on Linux. The C
 * library here is musl and has it, so this one file is compiled as there.
 */
const LOCALE_NAMES =
  "--eval=libgnulib_a-getlocalename_l-unsafe.o: private CPPFLAGS += -D__linux__"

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
        // The checks that a cross build can't run. Gnulib's own fdopendir would open every folder twice.
        "gl_cv_func_fdopendir_works=yes",
      ]),
      options,
    )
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
