import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { assertNoBuildPaths, cargoHome, cPathMap } from "../../../tools/offline/build-paths.ts"
import { buildEnvironment } from "./environment.ts"
import { foldFunctions, pinnedOptimizer } from "./fold.ts"
import { withoutNames } from "./names.ts"
import { buildOpenssl, hiddenCompilerOptions } from "./openssl.ts"
import { RustSdk, TARGET } from "./sdk.ts"
import { withSharedMemory } from "./shared-memory.ts"
import { prepareSources, root, SOURCES, upstream } from "./source.ts"

const BUILD = join(root, ".build")
const MIB = 1024 * 1024
/**
 * The runtime gives a program more than 256 MiB only if it begins with more. Codex needs more in a
 * long session, and 1 GiB is the most that a program can have.
 */
const CODEX_MEMORY = { initialBytes: 272 * MIB, maximumBytes: 1024 * MIB } as const
const HOST = "codex-code-mode-host"
const HELPER = {
  name: HOST,
  crate: HOST,
  memory: { initialBytes: 8 * MIB, maximumBytes: 192 * MIB },
} as const
const CLI = { name: "codex", crate: "codex-cli", memory: CODEX_MEMORY } as const
interface Build {
  readonly sdk: RustSdk
  readonly sources: Awaited<ReturnType<typeof prepareSources>>
  readonly configuration: readonly string[]
  readonly target: string
}

/**
 * For WASI, SQLite locks a database with a folder beside it. That folder stays when a process ends in the middle of its work, and
 * then nobody can open the database any more. This chooses the locks of `fcntl`, which end with the process.
 */
const SQLITE_FLAGS = '-DSQLITE_DEFAULT_UNIX_VFS="unix"'
/** A crate that takes Waffle for a browser calls JavaScript. That links, and ends the program with this message at the first call. */
const BROWSER_CALL = "cannot call wasm-bindgen imported functions"

const PROFILE = [
  // Paths of the build machine would differ in every checkout.
  'profile.release.trim-paths="all"',
  // The program has the names of its functions. Lines are of no use without backtraces.
  "profile.release.debug=0",
  // Deeply nested futures need more on a target without 64-bit pointers.
  ...["codex-core", "codex-cli"].map(
    (name) => `profile.release.package.${name}.rustflags=['-Zcrate-attr=recursion_limit="512"']`,
  ),
]

async function build(
  sdkRoot: string,
  out: string,
  target: string,
  helperOnly: boolean,
): Promise<void> {
  const optimizer = helperOnly ? undefined : pinnedOptimizer()
  const sources = await prepareSources()
  const sdk = new RustSdk(sdkRoot, buildEnvironment(upstream.commit, process.env))
  const configuration = [sdk.ports(), sources.config].concat(PROFILE)
  // A single Cargo invocation would unify features and apply the CLI size profile to the helper.
  const context = { sdk, sources, configuration, target }
  buildProgram(HELPER, context, join(dirname(out), HOST + ".wasm"))
  if (optimizer) buildProgram({ ...CLI, optimizer }, context, out)
}

function buildProgram(
  program: typeof HELPER | (typeof CLI & { optimizer: string }),
  { sdk, sources, configuration, target }: Build,
  out: string,
): void {
  const profile =
    "optimizer" in program ? configuration.concat('profile.release.opt-level="z"') : configuration
  // Reading the configuration runs Cargo too, so that must not change the lockfile either.
  const options = ["--locked", "--target", TARGET, "-p", program.crate].concat(
    profile.flatMap((entry) => ["--config", entry]),
  )
  const inputs = sdk.inputs(sources.workspace, options)
  const openssl = buildOpenssl(
    {
      source: sources.openssl,
      tools: inputs.tools,
      cflags: inputs.cflags,
      toolchain: inputs.identity,
      sourceDateEpoch: upstream.sourceDateEpoch,
      path: sdk.env.PATH!,
    },
    join(BUILD, "openssl"),
  )
  // One run then names every crate that fails.
  const args = ["waffle", "build", "--release", "--keep-going", "--bin", program.name]
  const unstable = ["-Zprofile-rustflags", "-Ztrim-paths"]
  execFileSync("cargo", args.concat(unstable, options), {
    cwd: sources.workspace,
    env: {
      ...sdk.env,
      ...hiddenCompilerOptions([
        ...(program.name === HOST ? [cPathMap(SOURCES, "sources")] : []),
        cPathMap(sources.workspace, "codex"),
        cPathMap(target, "build"),
        cPathMap(cargoHome(sdk.env), "cargo"),
      ]),
      CARGO_TARGET_DIR: target,
      CARGO_INCREMENTAL: "0",
      LIBSQLITE3_FLAGS: SQLITE_FLAGS,
      OPENSSL_DIR: openssl,
      OPENSSL_STATIC: "1",
      OPENSSL_NO_VENDOR: "1",
      SOURCE_DATE_EPOCH: String(upstream.sourceDateEpoch),
    },
    stdio: "inherit",
  })
  const linked = readFileSync(join(target, TARGET, "release", program.name + ".wasm"))
  const resized = withSharedMemory(linked, program.memory)
  const bytes =
    "optimizer" in program
      ? foldFunctions(program.optimizer, resized, BUILD)
      : Buffer.from(resized.buffer, resized.byteOffset, resized.byteLength)
  writeProgram(program.name, bytes, sdk, out, target)
}

function writeProgram(
  name: string,
  program: Buffer,
  sdk: RustSdk,
  out: string,
  target: string,
): void {
  assert.ok(!program.includes(BROWSER_CALL), "A crate was built for a browser")
  assertNoBuildPaths(name, program, sdk.env)
  for (const folder of [sdk.root, target])
    assert.ok(!program.includes(folder), `The program contains a path in ${folder}`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, withoutNames(program))
  writeFileSync(out.replace(/(\.wasm)?$/, ".named.wasm"), program)
}

const { values } = parseArgs({
  options: {
    sdk: { type: "string" },
    "helper-only": { type: "boolean", default: false },
    out: { type: "string", default: join(BUILD, "codex.wasm") },
    "target-dir": { type: "string", default: join(BUILD, "target") },
  },
})
const { sdk: sdkRoot } = values
assert.ok(sdkRoot, "Pass --sdk with the folder that installRustSdk returned as root")
await build(sdkRoot, resolve(values.out), resolve(values["target-dir"]), values["helper-only"])
