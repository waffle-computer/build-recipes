import { execFileSync } from "node:child_process"
import { delimiter, join, resolve } from "node:path"
import { installRustSdk } from "@waffle-os/runtime/tooling"
import { withCargoHome } from "../../../tools/offline/build-paths.ts"
import { root } from "./source.ts"

export const RUST_TARGET = "wasm32-unknown-waffle-threads"
const INSTALLATION = resolve(root, "../../.waffle-cache/rust-sdk")

/** The parts of `cargo waffle config` that the recipe reads. */
interface SdkInputs {
  /** Rust's specification of the target, a file. */
  readonly spec: string
  readonly tools: { readonly cargo: string; readonly rustc: string }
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

/** The Rust SDK of the locked runtime. */
export async function rustSdk(offline: boolean): Promise<RustSdk> {
  const sdk = await installRustSdk({ directory: INSTALLATION, offline })
  const env = withCargoHome(process.env)
  env.PATH = [sdk.bin, env.PATH].join(delimiter)
  const args = [join(sdk.root, "tools/rust-sdk/ports.ts")].concat(offline ? ["--offline"] : [])
  const ports = output("bun", args, sdk.root, env).trim()
  return { root: sdk.root, env, options: ["--target", RUST_TARGET, "--config", ports] }
}

/** What Cargo says about the crates of this target. */
export function cargoMetadata({ options, env }: RustSdk, source: string): string {
  const inputs = ["waffle", "config", "--locked"].concat(options)
  const { spec, tools }: SdkInputs = JSON.parse(output("cargo", inputs, source, env))
  const [, , ...crates] = options
  const args = ["-Zjson-target-spec", "metadata", "--locked", "--format-version=1"]
  // Cargo asks the compiler about the target, and only the SDK's knows its specification.
  const own = { ...env, RUSTC: tools.rustc }
  return output(tools.cargo, args.concat("--filter-platform", spec, crates), source, own)
}
