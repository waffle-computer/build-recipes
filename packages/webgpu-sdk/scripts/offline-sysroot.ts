import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  hasSysrootOutputs,
  readWasiLibcPin,
  runtimeBuildInputs,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
  type WasiLibcPin,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"

const repoRoot = resolve(import.meta.dirname, "../../..")
const runtimePackageRoot = realpathSync(runtimeBuildInputs().root)
const wasiLibcPinFile = join(runtimePackageRoot, "scripts/wasi-libc.json")
const WASI_SDK_CACHE_PREFIX = "/work/cache/wasi-sdk-"
const WASI_SDK_CACHE_SUFFIX = "-x86_64-linux"
const RECEIPT_FILE = "recipe.sha256"

export interface OfflineSysrootOptions {
  readonly target: WasiTarget
  readonly cpp: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly sysrootRoot?: string
  readonly pin?: WasiLibcPin
}

export type SysrootInstaller = (
  program: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
) => void

export interface EnsureWasiSysrootOptions {
  readonly target?: WasiTarget
  readonly cpp?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly sysrootRoot?: string
  readonly profile?: boolean
  readonly sockets?: boolean
  readonly runInstaller?: SysrootInstaller
}

function sha256FileBytes(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

export function resolvePinnedWasiEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (baseEnv.WASI_SDK_PATH && existsSync(baseEnv.WASI_SDK_PATH)) {
    return baseEnv
  }
  const libcPin = JSON.parse(readFileSync(wasiLibcPinFile, "utf8")) as {
    readonly wasiSdkVersion?: string
  }
  const version = libcPin.wasiSdkVersion
  if (!version) return baseEnv
  const candidate = `${WASI_SDK_CACHE_PREFIX}${version}${WASI_SDK_CACHE_SUFFIX}`
  if (!existsSync(join(candidate, "bin/clang"))) return baseEnv
  return { ...baseEnv, WASI_SDK_PATH: candidate }
}

function isWarmSysrootValid(recipe: {
  readonly root: string
  readonly waffle: string
  readonly target: WasiTarget
  readonly cpp: boolean
  readonly env: NodeJS.ProcessEnv
}): boolean {
  const cfg = wasiBuildConfiguration(recipe)
  const receipt = join(cfg.directory, RECEIPT_FILE)
  if (!existsSync(receipt)) return false
  if (readFileSync(receipt, "utf8") !== cfg.identity) return false
  return hasSysrootOutputs(cfg.sysroot, recipe.target, recipe.cpp)
}

function resolveOfflineSysrootAsset(
  archiveDir: string,
  overridePath: string | undefined,
  asset: { readonly asset: string; readonly sha256: string },
  label: string,
): string {
  if (overridePath !== undefined && overridePath.trim().length > 0) {
    const resolved = resolve(overridePath)
    assert.ok(
      existsSync(resolved),
      `Strict offline mode (WAFFLE_UPSTREAM_ARCHIVE_DIR=${archiveDir}): missing ${label} archive override at ${resolved}`,
    )
    assert.equal(
      sha256FileBytes(resolved),
      asset.sha256,
      `Strict offline mode (WAFFLE_UPSTREAM_ARCHIVE_DIR=${archiveDir}): ${label} archive checksum mismatch`,
    )
    return resolved
  }

  const candidates = [
    join(archiveDir, asset.asset),
    join(archiveDir, `${asset.sha256}.tar.gz`),
    join(archiveDir, `${asset.sha256}.archive`),
    join(archiveDir, `${asset.sha256}-${asset.asset}`),
  ]
  const found = candidates.find((candidate) => existsSync(candidate))
  assert.ok(
    found,
    `Strict offline mode (WAFFLE_UPSTREAM_ARCHIVE_DIR=${archiveDir}): missing pinned ${label} archive (${asset.asset} / ${asset.sha256})`,
  )
  assert.equal(
    sha256FileBytes(found),
    asset.sha256,
    `Strict offline mode (WAFFLE_UPSTREAM_ARCHIVE_DIR=${archiveDir}): ${label} archive checksum mismatch`,
  )
  return found
}

export function resolveOfflineSysrootEnv(options: OfflineSysrootOptions): NodeJS.ProcessEnv {
  const env = options.env ?? resolvePinnedWasiEnv()
  const archiveDir = env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir === undefined) return env
  assert.ok(
    archiveDir.trim().length > 0,
    "Strict offline mode: WAFFLE_UPSTREAM_ARCHIVE_DIR must be a non-empty directory path for wasi-libc sysroot",
  )
  if (env.WAFFLE_DEV_SYSROOT) return env

  const root = options.sysrootRoot ?? env.WAFFLE_SYSROOT_ROOT ?? repoRoot
  const recipe = {
    root,
    waffle: runtimePackageRoot,
    target: options.target,
    cpp: options.cpp,
    env,
  }
  if (options.pin === undefined && isWarmSysrootValid(recipe)) {
    return env
  }

  const pin = options.pin ?? readWasiLibcPin(runtimePackageRoot)
  const cArchive = resolveOfflineSysrootAsset(
    archiveDir,
    env.WAFFLE_WASI_LIBC_ARCHIVE,
    pin.sysroots[options.target],
    `wasi-libc (${options.target})`,
  )
  const nextEnv: NodeJS.ProcessEnv = { ...env, WAFFLE_WASI_LIBC_ARCHIVE: cArchive }
  if (!options.cpp) return nextEnv

  const cxxArchive = resolveOfflineSysrootAsset(
    archiveDir,
    env.WAFFLE_WASI_CXX_ARCHIVE,
    pin.cxxSysroots[options.target],
    `wasi-cxx (${options.target})`,
  )
  nextEnv.WAFFLE_WASI_CXX_ARCHIVE = cxxArchive
  return nextEnv
}

export function ensureWasiSysrootConfig(options: EnsureWasiSysrootOptions = {}) {
  const target = options.target ?? wasiTarget
  const cpp = options.cpp ?? false
  const baseEnv = options.env ?? resolvePinnedWasiEnv()
  const root = options.sysrootRoot ?? baseEnv.WAFFLE_SYSROOT_ROOT ?? repoRoot
  const env = resolveOfflineSysrootEnv({ target, cpp, env: baseEnv, sysrootRoot: root })
  const recipe = { root, waffle: runtimePackageRoot, target, cpp, env }
  const [program, args] = wasiSysrootCommand(recipe)
  const installer =
    options.runInstaller ??
    ((cmd, cmdArgs, opts) => {
      execFileSync(cmd, cmdArgs, { cwd: opts.cwd, env: opts.env, stdio: "inherit" })
    })
  installer(program, args, { cwd: root, env })
  return {
    env,
    cfg: wasiBuildConfiguration(recipe, {
      profile: options.profile ?? true,
      sockets: options.sockets ?? true,
    }),
  }
}
