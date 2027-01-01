import { execFileSync } from "node:child_process"
import { delimiter, join, resolve } from "node:path"

export const TARGET = "wasm32-unknown-waffle-threads"

/** The parts of `cargo waffle config` that the recipe reads. */
interface SdkInputs {
  readonly identity: string
  readonly cflags: readonly string[]
  readonly tools: { readonly cc: string; readonly ar: string; readonly ranlib: string }
}

/** An installed Rust SDK. `root` is what `installRustSdk` of `@waffle-os/runtime/tooling` returns. */
export class RustSdk {
  readonly root: string
  readonly env: NodeJS.ProcessEnv
  constructor(root: string, env: NodeJS.ProcessEnv) {
    this.root = resolve(root)
    this.env = { ...env, PATH: [join(this.root, "bin"), env.PATH].join(delimiter) }
  }
  /** Prepares the SDK's own versions of crates and returns the Cargo configuration that names them. */
  ports(): string {
    const script = join(this.root, "tools/rust-sdk/ports.ts")
    return this.output("bun", [script], this.root).trim().split("\n").at(-1)!
  }
  inputs(workspace: string, options: readonly string[]): SdkInputs {
    return JSON.parse(this.output("cargo", ["waffle", "config"].concat(options), workspace))
  }
  private output(command: string, args: readonly string[], cwd: string): string {
    return execFileSync(command, args, {
      cwd,
      env: this.env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    })
  }
}
