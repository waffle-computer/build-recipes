import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { buildEnvironment } from "./environment.ts"
import { RustSdk } from "./sdk.ts"
import { prepareSources, root, upstream } from "./source.ts"

const MANIFEST = "Cargo.toml"
const LOCK = "Cargo.lock"
const MEMBER = "async-utils"
const TOOLCHAIN = "rust-toolchain.toml"

function lockedPackages(directory: string): string[] {
  const lock = Bun.TOML.parse(readFileSync(join(directory, LOCK), "utf8")) as {
    package: Record<string, string>[]
  }
  return lock.package.map(({ name, version, source, checksum }) =>
    JSON.stringify({ name, version, source, checksum }),
  )
}

// Resolving the whole workspace fetches V8 and its Chromium submodules even for this one crate.
// Keep the crate, workspace dependencies, lints, toolchain and both sets of local ports intact.
function testWorkspace(workspace: string, directory: string): void {
  const manifest = Bun.TOML.parse(readFileSync(join(workspace, MANIFEST), "utf8")) as {
    workspace: { members: string[] }
    patch?: unknown
  }
  manifest.workspace.members = [MEMBER]
  delete manifest.patch
  writeFileSync(join(directory, MANIFEST), Bun.TOML.stringify(manifest))
  cpSync(join(workspace, MEMBER), join(directory, MEMBER), { recursive: true })
  for (const file of [LOCK, TOOLCHAIN]) copyFileSync(join(workspace, file), join(directory, file))
}

const { values } = parseArgs({ options: { sdk: { type: "string" } } })
if (!values.sdk) throw new Error("Pass --sdk with the root returned by installRustSdk")
const sdk = new RustSdk(values.sdk, buildEnvironment(upstream.commit, process.env))
const { workspace, config } = await prepareSources()
const args = ["--config", sdk.ports(), "--config", config]
const cwd = mkdtempSync(join(tmpdir(), "codex-async-utils-"))
const env = { ...sdk.env, CARGO_TARGET_DIR: join(root, ".build/test-rust") }
try {
  testWorkspace(workspace, cwd)
  // Let Cargo drop unused packages from the copy, then refuse any new input before compilation.
  execFileSync("cargo", ["tree", "--depth", "0"].concat(args), { cwd, env, stdio: "inherit" })
  const pinned = new Set(lockedPackages(workspace))
  for (const pkg of lockedPackages(cwd)) assert.ok(pinned.has(pkg), `Unpinned package: ${pkg}`)
  execFileSync("cargo", ["test", "--locked", "--lib"].concat(args), { cwd, env, stdio: "inherit" })
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
