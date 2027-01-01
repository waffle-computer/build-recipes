import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"
import {
  programOptimizationEnvironment,
  programOptimizationFlags,
  programOptimizationPolicy,
  programOptimizerPath,
  programReleaseEnvironment,
  runtimeBuildInputs,
  wasiBuildConfiguration,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import { sha256 } from "./snapshot.ts"
export {
  assertExactRegularFiles,
  assertRealDirectory,
  assertRegularFile,
  copyTreeFile,
  isDisjointPath,
  sha256,
} from "./snapshot.ts"

export interface ExecutableFingerprint {
  readonly command: string
  readonly binarySha256: string
}

export interface CompilerFingerprint {
  readonly command: string
  readonly version: string
  readonly sysroot: string
  readonly binarySha256: string
  readonly sysrootBinarySha256: string | null
  readonly wrapper: ExecutableFingerprint | null
  readonly workspaceWrapper: ExecutableFingerprint | null
}

export interface NodeToolchainFingerprint {
  readonly version: string
  readonly zlib: string
  readonly brotli: string
  readonly binarySha256: string
}

export interface CargoToolchainFingerprint {
  readonly command: string
  readonly version: string
  readonly binarySha256: string
  readonly effectiveConfig: unknown
}

export interface WasiSdkFingerprint {
  readonly identities: Readonly<Record<string, string>>
  readonly version: string
  readonly treeSha256: string
}

export interface WasmOptFingerprint {
  readonly version: string
  readonly binarySha256: string
  readonly policy: string
  readonly flags: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly releaseEnv: Readonly<Record<string, string>>
}

export interface HostToolFingerprint {
  readonly command: string
  readonly version: string
  readonly binarySha256: string
}

export interface TrackedFileDigest {
  readonly path: string
  readonly mode: number
  readonly sha256: string
}

export const defaultBuildEnvPattern =
  /^(CARGO(?:$|_)|RUSTFLAGS$|RUSTC(?:$|_)|RUSTUP_TOOLCHAIN$|CC$|CXX$|CFLAGS$|CXXFLAGS$|CPPFLAGS$|LDFLAGS$|WASI_SDK_PATH$|WASM_OPT$|BINARYEN_|SOURCE_DATE_EPOCH$|WAFFLIFY_CLI$)/

export function fileSha256(path: string): string {
  return sha256(readFileSync(path))
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function asRecord(value: unknown, label: string): Record<string, unknown> {
  assert.ok(isRecord(value), `Expected mapping for ${label}`)
  return value
}

export function resolveCommandPath(
  command: string,
  baseDir: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string {
  if (isAbsolute(command) || command.includes("/") || command.includes(sep)) {
    return realpathSync(resolve(baseDir, command))
  }
  const located = execFileSync("sh", ["-c", 'command -v "$1"', "sh", command], {
    cwd,
    env,
    encoding: "utf8",
  }).trim()
  assert.ok(located.length > 0, `Could not resolve executable: ${command}`)
  return realpathSync(resolve(cwd, located))
}

function cargoConfigProbeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, RUSTC_BOOTSTRAP: "1" }
}

export function readEffectiveCargoConfig(
  cargoCommand: string,
  root: string,
  env: NodeJS.ProcessEnv,
): string {
  return execFileSync(cargoCommand, ["-Z", "unstable-options", "config", "get", "--show-origin"], {
    cwd: root,
    env: cargoConfigProbeEnv(env),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  })
}

function parseOriginFromShowOriginLine(line: string): string {
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (quote === '"' && ch === "\\") {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === "#") return line.slice(index + 1).trim()
  }
  throw new Error(`Missing origin comment in cargo config get --show-origin output: ${line}`)
}

function cargoOriginBaseDir(origin: string, root: string): string {
  if (origin.startsWith("environment variable ") || origin.startsWith("--config ")) return root
  assert.ok(isAbsolute(origin), `Unsupported cargo config origin: ${origin}`)
  return dirname(dirname(origin))
}

function queryCargoBuildProgram(
  cargoCommand: string,
  key: "build.rustc" | "build.rustc-wrapper" | "build.rustc-workspace-wrapper",
  root: string,
  env: NodeJS.ProcessEnv,
): { readonly command: string; readonly baseDir: string } | null {
  const probeEnv = cargoConfigProbeEnv(env)
  const valueResult = spawnSync(
    cargoCommand,
    ["-Z", "unstable-options", "config", "get", "--format=json-value", key],
    { cwd: root, env: probeEnv, encoding: "utf8" },
  )
  if (valueResult.status !== 0) {
    const stderr = valueResult.stderr ?? ""
    if (stderr.includes(`config value \`${key}\` is not set`)) return null
    throw new Error(`cargo config get ${key} failed (${valueResult.status}): ${stderr}`)
  }
  const value: unknown = JSON.parse(valueResult.stdout)
  assert.equal(typeof value, "string", `Expected string for cargo config ${key}`)
  if ((value as string).length === 0) return null

  const originOutput = execFileSync(
    cargoCommand,
    ["-Z", "unstable-options", "config", "get", "--show-origin", key],
    { cwd: root, env: probeEnv, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  )
  const firstLine = originOutput.split("\n")[0] ?? ""
  const origin = parseOriginFromShowOriginLine(firstLine)
  return { command: value as string, baseDir: cargoOriginBaseDir(origin, root) }
}

function resolveEffectiveWrapper(
  envVar: "RUSTC_WRAPPER" | "RUSTC_WORKSPACE_WRAPPER",
  cargoKey: "build.rustc-wrapper" | "build.rustc-workspace-wrapper",
  cargoCommand: string,
  root: string,
  env: NodeJS.ProcessEnv,
): ExecutableFingerprint | null {
  const fromEnv = env[envVar]
  if (fromEnv !== undefined) {
    if (fromEnv.length === 0) return null
    return {
      command: fromEnv,
      binarySha256: fileSha256(resolveCommandPath(fromEnv, root, root, env)),
    }
  }
  const fromCargo = queryCargoBuildProgram(cargoCommand, cargoKey, root, env)
  if (!fromCargo) return null
  const resolved = resolveCommandPath(fromCargo.command, fromCargo.baseDir, root, env)
  return { command: fromCargo.command, binarySha256: fileSha256(resolved) }
}

export function measureEffectiveCompiler(
  cargoCommand: string,
  root: string,
  env: NodeJS.ProcessEnv,
): CompilerFingerprint {
  const rustcSpec =
    env.RUSTC && env.RUSTC.length > 0
      ? { command: env.RUSTC, baseDir: root }
      : (queryCargoBuildProgram(cargoCommand, "build.rustc", root, env) ?? {
          command: "rustc",
          baseDir: root,
        })

  const rustcPath = resolveCommandPath(rustcSpec.command, rustcSpec.baseDir, root, env)
  const execCommand =
    isAbsolute(rustcSpec.command) ||
    rustcSpec.command.includes("/") ||
    rustcSpec.command.includes(sep)
      ? resolve(rustcSpec.baseDir, rustcSpec.command)
      : rustcSpec.command
  const version = execFileSync(execCommand, ["--version", "--verbose"], {
    cwd: root,
    env,
    encoding: "utf8",
  }).trim()
  const sysroot = execFileSync(execCommand, ["--print", "sysroot"], {
    cwd: root,
    env,
    encoding: "utf8",
  }).trim()
  const sysrootRustc = resolve(sysroot, "bin/rustc")

  return {
    command: rustcSpec.command,
    version,
    sysroot,
    binarySha256: fileSha256(rustcPath),
    sysrootBinarySha256: existsSync(sysrootRustc) ? fileSha256(realpathSync(sysrootRustc)) : null,
    wrapper: resolveEffectiveWrapper(
      "RUSTC_WRAPPER",
      "build.rustc-wrapper",
      cargoCommand,
      root,
      env,
    ),
    workspaceWrapper: resolveEffectiveWrapper(
      "RUSTC_WORKSPACE_WRAPPER",
      "build.rustc-workspace-wrapper",
      cargoCommand,
      root,
      env,
    ),
  }
}

export function measureCargoToolchain(
  root: string,
  env: NodeJS.ProcessEnv,
): {
  readonly compiler: CompilerFingerprint
  readonly cargo: CargoToolchainFingerprint
} {
  const cargoCommand = "cargo"
  const cargoPath = resolveCommandPath(cargoCommand, root, root, env)
  return {
    compiler: measureEffectiveCompiler(cargoCommand, root, env),
    cargo: {
      command: cargoCommand,
      version: execFileSync(cargoCommand, ["--version"], {
        cwd: root,
        env,
        encoding: "utf8",
      }).trim(),
      binarySha256: fileSha256(cargoPath),
      effectiveConfig: readEffectiveCargoConfig(cargoCommand, root, env),
    },
  }
}

function hashSymlinkEntry(
  hash: ReturnType<typeof createHash>,
  sdkRealRoot: string,
  fullPath: string,
  relKey: string,
): void {
  const linkTarget = readlinkSync(fullPath)
  hash.update(`L\0${relKey}\0${linkTarget}\0`)
  if (!existsSync(fullPath)) return
  const resolvedTarget = realpathSync(fullPath)
  const insideSdk = resolvedTarget === sdkRealRoot || resolvedTarget.startsWith(sdkRealRoot + sep)
  if (insideSdk) return
  const targetStat = statSync(resolvedTarget)
  if (!targetStat.isFile()) return
  hash.update(`X\0${relKey}\0${targetStat.size}\0`)
  hash.update(readFileSync(resolvedTarget))
}

function walkDirectoryHash(
  hash: ReturnType<typeof createHash>,
  sdkRealRoot: string,
  directory: string,
  relativePrefix: string,
): void {
  for (const entryName of readdirSync(directory).toSorted()) {
    const fullPath = join(directory, entryName)
    const relKey = relativePrefix ? `${relativePrefix}/${entryName}` : entryName
    const stat = lstatSync(fullPath)
    if (stat.isSymbolicLink()) {
      hashSymlinkEntry(hash, sdkRealRoot, fullPath, relKey)
      continue
    }
    if (stat.isDirectory()) {
      hash.update(`D\0${relKey}\0`)
      walkDirectoryHash(hash, sdkRealRoot, fullPath, relKey)
      continue
    }
    if (stat.isFile()) {
      hash.update(`F\0${relKey}\0${stat.size}\0`)
      hash.update(readFileSync(fullPath))
    }
  }
}

export function hashDirectoryTree(rootDirectory: string): string {
  const sdkRealRoot = realpathSync(rootDirectory)
  const hash = createHash("sha256")
  walkDirectoryHash(hash, sdkRealRoot, sdkRealRoot, "")
  return hash.digest("hex")
}

export function measureNodeToolchain(
  root: string,
  env: NodeJS.ProcessEnv,
): NodeToolchainFingerprint {
  const output = execFileSync(
    "node",
    [
      "-e",
      'const fs = require("node:fs"); console.log(JSON.stringify({ version: process.version, zlib: process.versions.zlib, brotli: process.versions.brotli, path: fs.realpathSync(process.execPath) }));',
    ],
    { cwd: root, env, encoding: "utf8" },
  )
  const info = asRecord(JSON.parse(output), "node toolchain info")
  assert.ok(
    typeof info.version === "string" &&
      typeof info.zlib === "string" &&
      typeof info.brotli === "string" &&
      typeof info.path === "string",
    "Unexpected node toolchain info",
  )
  return {
    version: info.version,
    zlib: info.zlib,
    brotli: info.brotli,
    binarySha256: fileSha256(info.path),
  }
}

export function measureWasiSdk(
  root: string,
  env: NodeJS.ProcessEnv,
  targets: readonly WasiTarget[] = [wasiTarget],
  cpp = false,
): WasiSdkFingerprint {
  const waffleRoot = runtimeBuildInputs().root
  const orderedTargets = Array.from(new Set(targets))
  orderedTargets.sort()
  assert.ok(orderedTargets.length > 0, "measureWasiSdk requires at least one WASI target")
  const identities: Record<string, string> = {}
  let sdkDir = ""
  for (const target of orderedTargets) {
    const config = wasiBuildConfiguration(
      { root, waffle: waffleRoot, env, target, cpp },
      { profile: true },
    )
    identities[target] = config.identity
    sdkDir = config.sdk
  }
  return {
    identities,
    version: readFileSync(resolve(sdkDir, "VERSION"), "utf8"),
    treeSha256: hashDirectoryTree(sdkDir),
  }
}

export function measureWasmOpt(root: string, env: NodeJS.ProcessEnv): WasmOptFingerprint {
  const wasmOptPath = programOptimizerPath(root, env)
  const wasmOptVersion = execFileSync(wasmOptPath, ["--version"], {
    cwd: root,
    env: programOptimizationEnvironment,
    encoding: "utf8",
  }).trim()
  return {
    version: wasmOptVersion,
    binarySha256: fileSha256(wasmOptPath),
    policy: programOptimizationPolicy,
    flags: programOptimizationFlags,
    env: programOptimizationEnvironment,
    releaseEnv: programReleaseEnvironment,
  }
}

/** mise installs each shim as a link to its own executable, which picks the tool at run time. */
const MISE_EXECUTABLE = "mise"
// Bootstrap installations link shims directly to a versioned executable.
const MISE_BOOTSTRAP = /^mise-\d+\.\d+\.\d+$/

/**
 * Absolute path of the binary `command` runs under `env`. A mise shim resolves to mise itself,
 * whose choice of tool follows MISE_* variables and config files, so it is followed through
 * `mise which` to the installed binary it currently selects.
 */
export function resolveHostTool(command: string, root: string, env: NodeJS.ProcessEnv): string {
  const located = resolveCommandPath(command, root, root, env)
  const executable = basename(located)
  if (command === MISE_EXECUTABLE) return located
  if (executable !== MISE_EXECUTABLE && !MISE_BOOTSTRAP.test(executable)) return located
  const selected = execFileSync(located, ["which", command], {
    cwd: root,
    env,
    encoding: "utf8",
  }).trim()
  assert.ok(selected.length > 0, `mise selected no ${command} binary`)
  return realpathSync(resolve(root, selected))
}

/** Version line and content digest of the host tool binary at `path`. */
export function fingerprintHostTool(
  command: string,
  path: string,
  versionArgs: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv,
): HostToolFingerprint {
  const version = execFileSync(path, versionArgs, {
    cwd: root,
    env,
    encoding: "utf8",
  })
    .trim()
    .split("\n")[0]!
  return { command, version, binarySha256: fileSha256(path) }
}

export function measureHostTool(
  command: string,
  versionArgs: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv,
): HostToolFingerprint {
  return fingerprintHostTool(command, resolveHostTool(command, root, env), versionArgs, root, env)
}

/** The list of files at the top of a source archive. A checkout never has it. */
export const SOURCE_MANIFEST_FILENAME = "CORRESPONDING-SOURCE-MANIFEST.json"

/** The tracked files at `paths`: from Git, or in an unpacked source archive from its own list. */
function trackedFiles(root: string, paths: readonly string[]): readonly string[] {
  const manifestPath = resolve(root, SOURCE_MANIFEST_FILENAME)
  if (existsSync(manifestPath)) {
    const { files } = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      readonly files: readonly { readonly path: string }[]
    }
    return files
      .map((file) => file.path)
      .filter((file) => paths.some((path) => file === path || file.startsWith(`${path}/`)))
  }
  const output = execFileSync("git", ["ls-files", "-z", "--"].concat(paths), {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
  return output.split("\0").filter((entry) => entry.length > 0)
}

export function hashTrackedInputs(
  root: string,
  trackedPaths: readonly string[],
  label: string,
): TrackedFileDigest[] {
  const files = trackedFiles(root, trackedPaths).toSorted()
  assert.ok(files.length > 0, `No tracked ${label} input files found`)
  return files.map((filePath) => {
    const absPath = resolve(root, filePath)
    const stat = lstatSync(absPath)
    const mode = (stat.mode & 0o111) !== 0 ? 0o755 : 0o644
    return { path: filePath, mode, sha256: fileSha256(absPath) }
  })
}

export function effectiveBuildEnv(
  env: NodeJS.ProcessEnv,
  pattern = defaultBuildEnvPattern,
): Record<string, string> {
  const selected: Record<string, string> = {}
  const keys = Object.keys(env)
  keys.sort()
  for (const key of keys) {
    const value = env[key]
    if (value !== undefined && pattern.test(key)) selected[key] = value
  }
  return selected
}

export function requiredEnv(env: NodeJS.ProcessEnv, envName: string): string {
  const value = env[envName]
  assert.ok(
    typeof value === "string" && value.length > 0,
    `Missing required environment variable: ${envName}`,
  )
  return value
}
