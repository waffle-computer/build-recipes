import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { delimiter, dirname, join, resolve } from "node:path"
import {
  installRustSdk,
  readWasiLibcPin,
  runtimeBuildInputs,
  WASI_THREADS_TARGET,
} from "@waffle-os/runtime/tooling"
import { LINKED_LIBRARY, verifyLibraryNotices } from "../notices/library-notices.ts"
import { withCargoHome } from "./build-paths.ts"
import { assertCratesKept, keepCrateArchives, type CrateMetadata } from "./crate-archives.ts"
import { RUST_SDK_LIBRARY } from "../release-schema.ts"

export const RUST_TARGET = "wasm32-unknown-waffle-threads"
/**
 * Inside of the program's source. Cargo identifies the crates that the SDK changes by their folder, and the program's
 * symbols have that identity. Only below the workspace is it the same in every checkout.
 */
const INSTALLATION = ".waffle-rust-sdk"
const LOCKFILE = "Cargo.lock"
/** Where `scripts/provision-wasi-libc.ts` keeps the archives that it has checked. */
const LIBC_ARCHIVES = resolve(import.meta.dirname, "../../.waffle-cache/wasi-libc/archives")
const LIBC_ARCHIVE_ENV = "WAFFLE_WASI_LIBC_ARCHIVE"

/** The parts of `cargo waffle config` that a recipe reads. */
interface SdkInputs {
  /** Rust's specification of the target, a file. */
  readonly spec: string
  readonly tools: { readonly cargo: string; readonly rustc: string }
  /** The folder of the crate `libc` that the SDK links instead of the one in the program's lockfile. */
  readonly libc: string
}

export interface RustSdk {
  readonly root: string
  readonly env: NodeJS.ProcessEnv
  /** Selects the target and the SDK's versions of crates, for every Cargo command. */
  readonly options: readonly string[]
}

const output = (command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) =>
  execFileSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  })

/** The SDK installs a C library of its own. CI has downloaded it before and gives the build no token for another time. */
function libcArchive(): NodeJS.ProcessEnv {
  const pin = readWasiLibcPin(runtimeBuildInputs().root)
  const { asset, sha256 } = pin.sysroots[WASI_THREADS_TARGET]
  const archive = join(LIBC_ARCHIVES, `${sha256}-${asset}`)
  return existsSync(archive) ? { [LIBC_ARCHIVE_ENV]: archive } : {}
}

/** The Rust SDK of the locked runtime, for the program in `source`. */
export async function rustSdk(source: string, offline: boolean): Promise<RustSdk> {
  const sdk = await installRustSdk({ directory: join(source, INSTALLATION), offline })
  const env = { ...withCargoHome(process.env), ...libcArchive() }
  env.PATH = [sdk.bin, env.PATH].join(delimiter)
  const args = [join(sdk.root, "tools/rust-sdk/ports.ts")].concat(offline ? ["--offline"] : [])
  const ports = output("bun", args, sdk.root, env).trim()
  return { root: sdk.root, env, options: ["--target", RUST_TARGET, "--config", ports] }
}

/** What Cargo says about the program's crates, with the same replacements as in `cargo waffle build`. */
function cargoMetadata(sdk: RustSdk, { spec, tools, libc }: SdkInputs, source: string) {
  const [, , ...ports] = sdk.options
  const args = ["-Zjson-target-spec", "metadata", "--locked", "--format-version=1"]
    .concat("--filter-platform", spec, ports)
    .concat("--config", `paths=[${JSON.stringify(libc)}]`)
  // Cargo asks the compiler about the target, and only the SDK's knows its specification.
  const env = { ...sdk.env, RUSTC: tools.rustc }
  const metadata: CrateMetadata = JSON.parse(output(tools.cargo, args, source, env))
  const linked = metadata.packages.filter(({ name }) => name === "libc")
  assert.deepEqual(
    linked.map(({ manifest_path: path }) => path),
    [join(libc, "Cargo.toml")],
    "The program links the SDK's libc",
  )
  return metadata
}

/** The folder of the standard library that the SDK compiles, after checking that it is the pinned one. */
function standardLibrary({ tools }: SdkInputs): string {
  // rustup keeps the release's list of archives, with their checksums, in every toolchain.
  const toolchain = dirname(dirname(realpathSync(tools.cargo)))
  const archives = join(toolchain, "lib/rustlib/multirust-channel-manifest.toml")
  const { version, archive } = RUST_SDK_LIBRARY
  assert.ok(
    readFileSync(archives, "utf8").includes(archive.sha256),
    `The Rust SDK no longer builds the library of ${version}. Update RUST_SDK_LIBRARY`,
  )
  const library = join(dirname(dirname(tools.rustc)), "lib/rustlib/src/rust/library")
  assert.ok(existsSync(library), `The Rust SDK has no ${library}`)
  verifyLibraryNotices(LINKED_LIBRARY.RUST_SDK_STD, library)
  return library
}

/**
 * Keeps the published archive of every crate that the program, the SDK's changed crates and the standard library name
 * in their lockfiles, and returns what Cargo says about the program's.
 */
export function keepRustSources(sdk: RustSdk, source: string, directory: string): CrateMetadata {
  const config = ["waffle", "config", "--locked"].concat(sdk.options)
  const inputs: SdkInputs = JSON.parse(output("cargo", config, source, sdk.env))
  const metadata = cargoMetadata(sdk, inputs, source)
  const changed = ["ports", "libc-source"].map((name) => join(sdk.root, "tools/rust-sdk", name))
  const workspaces = [source, standardLibrary(inputs)].concat(changed)
  const [, , ...ports] = sdk.options
  for (const workspace of workspaces) {
    const args = ["fetch", "--locked", "--manifest-path", join(workspace, "Cargo.toml")]
    // Outside of the workspaces, because the library's own settings know only the crates beside it.
    output(inputs.tools.cargo, args.concat(workspace === source ? ports : []), sdk.root, sdk.env)
  }
  keepCrateArchives(
    workspaces.map((workspace) => join(workspace, LOCKFILE)),
    directory,
  )
  assertCratesKept(metadata, directory)
  return metadata
}
