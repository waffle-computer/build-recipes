import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import {
  runtimeBuildInputs,
  WASI_THREADS_TARGET,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import lockManifest from "../sources.lock.json" with { type: "json" }

export const ALL_SDL3_TARGETS: readonly WasiTarget[] = [wasiTarget, WASI_THREADS_TARGET]
export const packageRoot = resolve(import.meta.dirname, "..")
export const repoRoot = resolve(packageRoot, "../..")
export const runtimePackageRoot = realpathSync(runtimeBuildInputs().root)
export const buildRoot = join(packageRoot, ".build")
export const waylandDepsOutDir = join(buildRoot, "wayland-deps")
export const sdlOutDir = join(buildRoot, "sdl3")
export const demoOutDir = join(buildRoot, "demos")
export const toolchainFile = join(runtimePackageRoot, "cmake/waffle-toolchain.cmake")
export const wasiLibcPinFile = join(runtimePackageRoot, "scripts/wasi-libc.json")
export const sourcesLock = lockManifest

const SHARED_SDL_CACHE = "/work/cache/sdl3-sources"
const MISE_NINJA_SPEC = "ninja@1.13.2"
const WASI_SDK_CACHE_PREFIX = "/work/cache/wasi-sdk-"
const WASI_SDK_CACHE_SUFFIX = "-x86_64-linux"
const STAMP_FILE = ".waffle-stamp"

export function resolveSourceCacheDir(): string {
  const override = process.env.WAFFLE_SDL3_SOURCE_CACHE
  if (override && override.length > 0) return resolve(override)
  if (existsSync("/work/cache")) return SHARED_SDL_CACHE
  return join(repoRoot, ".waffle-cache/sdl3-sources")
}

function isExecutableNinja(candidate: string): boolean {
  if (!candidate || !existsSync(candidate)) return false
  return spawnSync(candidate, ["--version"], { stdio: "ignore" }).status === 0
}

export function resolveNinjaPath(): string {
  const override = process.env.NINJA
  if (override && isExecutableNinja(override)) return override
  const direct = spawnSync("which", ["ninja"], { encoding: "utf8" })
  if (direct.status === 0) {
    const candidate = direct.stdout.trim()
    if (isExecutableNinja(candidate)) return candidate
  }
  const viaMise = spawnSync("mise", ["x", MISE_NINJA_SPEC, "--", "which", "ninja"], {
    encoding: "utf8",
  })
  if (viaMise.status === 0) {
    const candidate = viaMise.stdout.trim()
    if (isExecutableNinja(candidate)) return candidate
  }
  throw new Error(
    `Unable to locate working ninja on PATH or via 'mise x ${MISE_NINJA_SPEC} -- which ninja'`,
  )
}

export function resolvePinnedWasiEnv(): NodeJS.ProcessEnv {
  if (process.env.WASI_SDK_PATH && existsSync(process.env.WASI_SDK_PATH)) {
    return process.env
  }
  const libcPin = JSON.parse(readFileSync(wasiLibcPinFile, "utf8")) as {
    readonly wasiSdkVersion?: string
  }
  const version = libcPin.wasiSdkVersion
  if (!version) return process.env
  const candidate = `${WASI_SDK_CACHE_PREFIX}${version}${WASI_SDK_CACHE_SUFFIX}`
  if (!existsSync(join(candidate, "bin/clang"))) return process.env
  return { ...process.env, WASI_SDK_PATH: candidate }
}

export function ensureWasiConfig(target: WasiTarget = wasiTarget, cpp = true) {
  const env = resolvePinnedWasiEnv()
  const recipe = { root: repoRoot, waffle: runtimePackageRoot, target, cpp, env }
  const [program, args] = wasiSysrootCommand(recipe)
  execFileSync(program, args, { cwd: repoRoot, env, stdio: "inherit" })
  return {
    env,
    cfg: wasiBuildConfiguration(recipe, { profile: true, sockets: true }),
  }
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function sha256String(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

export function isStampCurrent(dir: string, key: string): boolean {
  const stampPath = join(dir, STAMP_FILE)
  if (!existsSync(stampPath)) return false
  return readFileSync(stampPath, "utf8").trim() === key
}

export function writeStamp(dir: string, key: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, STAMP_FILE), `${key}\n`)
}

export function applyPatchFile(targetDir: string, patchPath: string): void {
  assert.ok(existsSync(patchPath), `Missing patch file: ${patchPath}`)
  const dryRun = spawnSync("patch", ["-p1", "--forward", "--batch", "--dry-run", "-i", patchPath], {
    cwd: targetDir,
    encoding: "utf8",
  })
  if (dryRun.status !== 0) {
    const reverseCheck = spawnSync(
      "patch",
      ["-p1", "--reverse", "--batch", "--dry-run", "-i", patchPath],
      { cwd: targetDir, encoding: "utf8" },
    )
    if (reverseCheck.status === 0) return
    throw new Error(
      `Failed to apply patch ${patchPath} to ${targetDir}:\n${dryRun.stdout}\n${dryRun.stderr}`,
    )
  }
  execFileSync("patch", ["-p1", "--forward", "--batch", "-i", patchPath], {
    cwd: targetDir,
    stdio: "inherit",
  })
}

export function cloneDirectoryTree(srcDir: string, destDir: string): void {
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(dirname(destDir), { recursive: true })
  execFileSync("cp", ["-a", "--reflink=auto", srcDir, destDir], { stdio: "inherit" })
}

export function fileByteSize(path: string): number {
  return statSync(path).size
}
