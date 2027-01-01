import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { cPathMap } from "../../../tools/offline/build-paths.ts"

/** Where the finished library looks for certificates and settings in the guest. */
const GUEST = { PREFIX: "/usr", SETTINGS: "/etc/ssl" } as const
const OPTIONS = [
  "linux-generic32",
  `--prefix=${GUEST.PREFIX}`,
  `--openssldir=${GUEST.SETTINGS}`,
  "--libdir=lib",
  "threads",
].concat(
  [
    "afalgeng",
    "apps",
    "asm",
    "async",
    "docs",
    "dso",
    "engine",
    "ktls",
    "module",
    "pic",
    "secure-memory",
    "shared",
    "tests",
  ].map((feature) => `no-${feature}`),
)

export interface OpensslInputs {
  readonly source: { readonly tree: string; readonly identity: string }
  readonly tools: { readonly cc: string; readonly ar: string; readonly ranlib: string }
  readonly cflags: readonly string[]
  /** Identity of the compiler and C library. */
  readonly toolchain: string
  readonly sourceDateEpoch: number
  readonly path: string
}

/**
 * The compiler reads these options from the environment. In `CC` or `CFLAGS` they would end up in
 * the library, which tells its users how it was compiled.
 */
export function hiddenCompilerOptions(options: readonly string[]): NodeJS.ProcessEnv {
  return { CCC_OVERRIDE_OPTIONS: ["#"].concat(options.map((option) => `+${option}`)).join(" ") }
}

function compile(inputs: OpensslInputs, build: string, stage: string): void {
  const { cc, ar, ranlib } = inputs.tools
  const options = inputs.cflags.concat(cPathMap(build, "openssl"))
  const env = {
    PATH: [dirname(cc), inputs.path].join(":"),
    CC: "clang",
    AR: ar,
    RANLIB: ranlib,
    SOURCE_DATE_EPOCH: String(inputs.sourceDateEpoch),
    ...hiddenCompilerOptions(options),
  }
  const run = (command: string, args: readonly string[]) =>
    execFileSync(command, args, { cwd: build, env, stdio: ["ignore", 2, 2] })
  run("perl", ["./Configure"].concat(OPTIONS))
  run("make", ["-j3", "build_libs"])
  run("make", ["install_dev", `DESTDIR=${stage}`])
}

/** Static OpenSSL for the SDK's target, built once for each compiler, C library and set of options. */
export function buildOpenssl(inputs: OpensslInputs, cache: string): string {
  const key = [inputs.source.identity, inputs.toolchain, inputs.cflags, OPTIONS]
  const identity = createHash("sha256").update(JSON.stringify(key)).digest("hex")
  const finished = join(cache, identity)
  const library = join(finished, GUEST.PREFIX)
  if (existsSync(finished)) return library
  mkdirSync(cache, { recursive: true })
  const scratch = mkdtempSync(join(cache, ".openssl-"))
  try {
    const [build, stage] = [join(scratch, "build"), join(scratch, "stage")]
    cpSync(inputs.source.tree, build, { recursive: true })
    compile(inputs, build, stage)
    renameSync(stage, finished)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return library
}
