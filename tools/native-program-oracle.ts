import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"

const workspaceRoot = resolve(import.meta.dirname, "..")
const toolchainFile = resolve(workspaceRoot, "rust-toolchain.toml")
const RECORDING_SCHEMA = 1
const RECORDING_INDENT = 2
const NATIVE_TIMEOUT_MS = 120_000
const NATIVE_OUTPUT_LIMIT = 256 * 1024 * 1024

export const nativeOracleEnvironment = { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" } as const

export const sha256 = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex")

export const fileSha256 = (path: string): string => sha256(readFileSync(path))

export function pinnedRustToolchain(): string {
  const channel = /^channel = "([^"]+)"$/m.exec(readFileSync(toolchainFile, "utf8"))?.[1]
  assert.ok(channel, "rust-toolchain.toml names no channel")
  return channel
}

export interface NativeProgramBuild {
  readonly cwd: string
  readonly cargoArgs: readonly string[]
  readonly targetDirectory: string
  readonly binary: string
  readonly env?: Readonly<Record<string, string>>
}

function hostCargoEnvironment(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const kept = ["PATH", "HOME", "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN"] as const
  const inherited = Object.fromEntries(
    kept.flatMap((entryName) => {
      const value = process.env[entryName]
      return value === undefined ? [] : [[entryName, value]]
    }),
  )
  return { ...inherited, ...extra }
}

export function buildNativeProgram(build: NativeProgramBuild): string {
  const args = ["build", "--locked", "--release", "--target-dir", build.targetDirectory]
  execFileSync("cargo", args.concat(build.cargoArgs), {
    cwd: build.cwd,
    env: hostCargoEnvironment(build.env),
    stdio: "inherit",
  })
  return resolve(build.targetDirectory, "release", build.binary)
}

export interface NativeRun {
  readonly status: number
  readonly stdout: Buffer
  readonly stderr: Buffer
}

export function runNative(
  binary: string,
  args: readonly string[],
  cwd: string,
  input: Uint8Array = new Uint8Array(),
): NativeRun {
  const result = spawnSync(binary, args, {
    cwd,
    env: nativeOracleEnvironment,
    input,
    maxBuffer: NATIVE_OUTPUT_LIMIT,
    timeout: NATIVE_TIMEOUT_MS,
  })
  assert.equal(result.error, undefined, `${binary} failed to run`)
  assert.equal(result.signal, null, `${binary} ended by ${result.signal}`)
  assert.ok(result.status !== null)
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

export function materializeTree(
  root: string,
  files: Readonly<Record<string, string | Uint8Array>>,
): void {
  for (const [path, content] of Object.entries(files)) {
    const full = resolve(root, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
}

export interface OracleCase {
  readonly name: string
  readonly args: readonly string[]
}

export interface NativeRecording<Identity, Observation, Case extends OracleCase = OracleCase> {
  readonly schema: typeof RECORDING_SCHEMA
  readonly identity: Identity
  readonly cases: readonly (Case & Observation)[]
}

export function nativeRecording<Identity, Observation, Case extends OracleCase>(
  identity: Identity,
  cases: readonly (Case & Observation)[],
): NativeRecording<Identity, Observation, Case> {
  return { schema: RECORDING_SCHEMA, identity, cases }
}

export function writeNativeRecording(
  path: string,
  recording: NativeRecording<unknown, unknown, OracleCase>,
): void {
  writeFileSync(path, `${JSON.stringify(recording, null, RECORDING_INDENT)}\n`)
}

function definition(recorded: object, keys: readonly string[]): Record<string, unknown> {
  const fields = new Map(Object.entries(recorded))
  return Object.fromEntries(keys.map((key) => [key, fields.get(key)]))
}

export function checkNativeRecording<Identity, Observation, Case extends OracleCase>(
  recording: NativeRecording<Identity, Observation, Case>,
  identity: Identity,
  cases: readonly Case[],
): NativeRecording<Identity, Observation, Case> {
  assert.equal(recording.schema, RECORDING_SCHEMA, "Unknown native recording schema")
  assert.deepEqual(recording.identity, identity, "Native oracle source or toolchain changed")
  const keys = Array.from(new Set(cases.flatMap((entry) => Object.keys(entry))))
  assert.deepEqual(
    recording.cases.map((recorded) => definition(recorded, keys)),
    cases.map((entry) => definition(entry, keys)),
    "Native recording must match the complete ordered case matrix",
  )
  return recording
}
