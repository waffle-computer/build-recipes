import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import {
  runtimeBuildInputs,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import lockManifest from "../sources.lock.json" with { type: "json" }

export const packageRoot = resolve(import.meta.dirname, "..")
export const repoRoot = resolve(packageRoot, "../..")
export const runtimePackageRoot = realpathSync(runtimeBuildInputs().root)
export const buildRoot = join(packageRoot, ".build")
export const tintOutDir = join(buildRoot, "tint")
export const winkOutDir = join(buildRoot, "wink")
export const demosOutDir = join(buildRoot, "demos")
export const toolchainFile = join(runtimePackageRoot, "cmake/waffle-toolchain.cmake")
export const wasiLibcPinFile = join(runtimePackageRoot, "scripts/wasi-libc.json")
export const sourcesLock = lockManifest

const SHARED_WINK_CACHE = "/work/cache/wink-sources"
const MISE_NINJA_SPEC = "ninja@1.13.2"
const WASI_SDK_CACHE_PREFIX = "/work/cache/wasi-sdk-"
const WASI_SDK_CACHE_SUFFIX = "-x86_64-linux"
const STAMP_FILE = ".waffle-stamp"
const NM_MAX_BUFFER_BYTES = 64 * 1024 * 1024
const OBJDUMP_MAX_BUFFER_BYTES = 512 * 1024 * 1024
const FORBIDDEN_EMSCRIPTEN_SYMBOLS = /\b(?:wink_js_|gex_wgpu_jspi_|emscripten_)\w*/
const ATOMIC_INSTRUCTION_PATTERN = /\b(?:memory\.atomic|i32\.atomic|i64\.atomic|atomic\.fence)\b/

export function resolveSourceCacheDir(): string {
  const override = process.env.WAFFLE_WINK_SOURCE_CACHE
  if (override && override.length > 0) return resolve(override)
  if (existsSync("/work/cache")) return SHARED_WINK_CACHE
  return join(repoRoot, ".waffle-cache/wink-sources")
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

export function ensureCppWasiConfig(target: WasiTarget = wasiTarget) {
  const env = resolvePinnedWasiEnv()
  const recipe = { root: repoRoot, waffle: runtimePackageRoot, target, cpp: true, env }
  const [program, args] = wasiSysrootCommand(recipe)
  execFileSync(program, args, { cwd: repoRoot, env, stdio: "inherit" })
  return {
    env,
    cfg: wasiBuildConfiguration(recipe, { profile: true, sockets: true }),
  }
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

function copyMatchingDirEntries(
  current: string,
  srcRoot: string,
  destRoot: string,
  extensions: readonly string[],
  stack: string[],
): number {
  let copied = 0
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const fullPath = join(current, entry.name)
    if (entry.isDirectory()) {
      stack.push(fullPath)
      continue
    }
    if (!extensions.some((ext) => entry.name.endsWith(ext))) continue
    const outPath = join(destRoot, relative(srcRoot, fullPath))
    mkdirSync(dirname(outPath), { recursive: true })
    copyFileSync(fullPath, outPath)
    copied += 1
  }
  return copied
}

export function copyMatchingTree(
  srcRoot: string,
  subDir: string,
  destRoot: string,
  extensions: readonly string[],
): number {
  const startDir = join(srcRoot, subDir)
  assert.ok(existsSync(startDir), `Missing source header dir: ${startDir}`)
  let copied = 0
  const stack: string[] = [startDir]
  while (stack.length > 0) {
    copied += copyMatchingDirEntries(stack.pop()!, srcRoot, destRoot, extensions, stack)
  }
  return copied
}

function collectPatternMatchesInDir(
  current: string,
  pattern: RegExp,
  stack: string[],
  matches: string[],
): void {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const fullPath = join(current, entry.name)
    if (entry.isDirectory()) {
      stack.push(fullPath)
      continue
    }
    if (!pattern.test(entry.name)) continue
    matches.push(fullPath)
  }
}

export function findFilesByPattern(rootDir: string, pattern: RegExp): string[] {
  if (!existsSync(rootDir)) return []
  const matches: string[] = []
  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    collectPatternMatchesInDir(stack.pop()!, pattern, stack, matches)
  }
  matches.sort()
  return matches
}

export function verifySingleThreadedArchiveHygiene(
  sdkPath: string,
  archivePath: string,
  label: string,
): void {
  const llvmNm = join(sdkPath, "bin/llvm-nm")
  const llvmObjdump = join(sdkPath, "bin/llvm-objdump")
  const undefs = execFileSync(llvmNm, ["-u", archivePath], {
    encoding: "utf8",
    maxBuffer: NM_MAX_BUFFER_BYTES,
  })
  const forbidden = undefs.match(FORBIDDEN_EMSCRIPTEN_SYMBOLS)
  assert.equal(
    forbidden,
    null,
    `${label} must not reference Emscripten/JSPI symbols, found: ${forbidden?.[0]}`,
  )
  const disasm = execFileSync(llvmObjdump, ["-d", archivePath], {
    encoding: "utf8",
    maxBuffer: OBJDUMP_MAX_BUFFER_BYTES,
  })
  const atomic = disasm.match(ATOMIC_INSTRUCTION_PATTERN)
  assert.equal(
    atomic,
    null,
    `Single-threaded ${label} must contain zero atomic instructions, found: ${atomic?.[0]}`,
  )
}

export function cloneDirectoryTree(srcDir: string, destDir: string): void {
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(dirname(destDir), { recursive: true })
  execFileSync("cp", ["-a", "--reflink=auto", srcDir, destDir], { stdio: "inherit" })
}

export function fileByteSize(path: string): number {
  return statSync(path).size
}
