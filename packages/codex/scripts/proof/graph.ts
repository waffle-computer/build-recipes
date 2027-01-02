import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { dirname, join, resolve } from "node:path"
import { rustSdk } from "../../../../tools/offline/rust-sdk.ts"
import { sha256Hex } from "../../../../tools/runtime-bootstrap.ts"
import { prepareSources, root } from "../source.ts"

export const REPO = resolve(root, "../..")
export const PROGRAM = { cli: "codex-cli", host: "codex-code-mode-host" } as const
export const EDGES = { target: "normal,no-proc-macro", all: "normal,build" } as const
export const LOCK = "Cargo.lock"
const CONFIG = "--config"
const CARGO = "cargo"

interface Inputs {
  spec: string
  libc: string
  tools: { cargo: string; rustc: string }
}

export async function context(offline: boolean) {
  const { workspace, config, openssl } = await prepareSources()
  const sdk = await rustSdk(join(root, ".build"), offline)
  const options = sdk.options.concat(CONFIG, config)
  const args = ["waffle", "config", offline ? "--frozen" : "--locked"].concat(options)
  const output = execFileSync(CARGO, args, { cwd: workspace, env: sdk.env, encoding: "utf8" })
  const { spec, libc, tools }: Inputs = JSON.parse(output)
  const library = resolve(dirname(tools.rustc), "../lib/rustlib/src/rust/library")
  const overrides = options.slice(2)
  const env = { ...sdk.env, RUSTC: tools.rustc }
  const resolveOptions = overrides.concat(CONFIG, `paths=[${JSON.stringify(libc)}]`)
  return {
    workspace,
    sdk,
    library,
    tools,
    overrides,
    resolveOptions,
    spec,
    env,
    opensslRoot: dirname(openssl.tree),
  }
}

export type Context = Awaited<ReturnType<typeof context>>

// Cargo adds a checkout path or a Git URL after the version and marks repeated subtrees with (*).
export function graph(rows: string) {
  const packages = new Map<string, string>()
  const features = new Set<string>()
  for (const row of rows.trimEnd().split("\n")) {
    const match = /^(\S+) v([^ |]+)(?: [^|]*)?\|([^|]*)\|(.*)$/.exec(row)
    assert.ok(match, `Unexpected Cargo row: ${row}`)
    const [, name, version, license, flags] = match
    const key = `${name}@${version}`
    assert.equal(packages.get(key) ?? license, license, key)
    packages.set(key, license)
    features.add(key + "|" + flags.replace(/\s*\(\*\)$/, ""))
  }
  const lines = Array.from(features)
  lines.sort()
  return { packages, featuresSha256: sha256Hex(Buffer.from(lines.join("\n"))) }
}

export function resolveGraph(input: Context, program: string, edges: string) {
  const args = ["-Zjson-target-spec", "tree", "--frozen", "--target", input.spec].concat(
    input.resolveOptions,
    "-p",
    program,
    "-e",
    edges,
    "--prefix",
    "none",
    "--format",
    "{p}|{l}|{f}",
  )
  return graph(
    execFileSync(input.tools.cargo, args, {
      cwd: input.workspace,
      env: input.env,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
    }),
  )
}
