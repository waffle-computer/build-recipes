import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { buildEnvironment } from "./environment.ts"
import { RustSdk } from "./sdk.ts"
import { prepareSources, root, upstream } from "./source.ts"

const { values } = parseArgs({ options: { sdk: { type: "string" } } })
if (!values.sdk) throw new Error("Pass --sdk with the root returned by installRustSdk")
const sdk = new RustSdk(values.sdk, buildEnvironment(upstream.commit, process.env))
const { workspace, config } = await prepareSources()
const args = ["test", "--locked", "--lib", "--config", sdk.ports(), "--config", config]
execFileSync("cargo", args.concat("-p", "codex-async-utils"), {
  cwd: workspace,
  env: { ...sdk.env, CARGO_TARGET_DIR: join(root, ".build/test-rust") },
  stdio: "inherit",
})
