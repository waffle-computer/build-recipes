import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import {
  runtimeBuildInputs,
  WASI_THREADS_TARGET,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import {
  ensureWasiSysrootConfig,
  resolveOfflineSysrootEnv,
  resolvePinnedWasiEnv,
  type SysrootInstaller,
} from "../../webgpu-sdk/scripts/offline-sysroot.ts"
import lockManifest from "../sources.lock.json" with { type: "json" }

export const ALL_WINK_TARGETS: readonly WasiTarget[] = [wasiTarget, WASI_THREADS_TARGET]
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

export function tintOutDirForTarget(target: WasiTarget): string {
  return join(tintOutDir, target)
}

export function winkOutDirForTarget(target: WasiTarget): string {
  return join(winkOutDir, target)
}

const SHARED_WINK_CACHE = "/work/cache/wink-sources"
const MISE_NINJA_SPEC = "ninja@1.13.2"
const STAMP_FILE = ".waffle-stamp"
export const WASI_THREADS_COMPILE_FLAGS = ["-pthread", "-matomics", "-mbulk-memory"] as const
export const SOURCE_PIN_MANIFEST_FILE = ".waffle-source-pins.json"
const SOURCE_PIN_SCHEMA_VERSION = 1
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

export {
  ensureWasiSysrootConfig,
  resolveOfflineSysrootEnv,
  resolvePinnedWasiEnv,
  type SysrootInstaller,
}

export function ensureCppWasiConfig(
  target: WasiTarget = wasiTarget,
  runInstaller?: SysrootInstaller,
) {
  return ensureWasiSysrootConfig({ target, cpp: true, runInstaller })
}

function setOrDeleteEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key]
    return
  }
  process.env[key] = value
}

export function applyEnvOverrides(
  overrides: Readonly<Record<string, string | undefined>>,
): Map<string, string | undefined> {
  const saved = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key])
    setOrDeleteEnv(key, value)
  }
  return saved
}

export function restoreEnv(saved: ReadonlyMap<string, string | undefined>): void {
  for (const [key, value] of saved) {
    setOrDeleteEnv(key, value)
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

export function resolveOfflineArchive(
  archiveDir: string,
  label: string,
  expectedSha256: string | undefined,
): string {
  assert.ok(
    archiveDir.trim().length > 0,
    `Strict offline mode: WAFFLE_UPSTREAM_ARCHIVE_DIR must be a non-empty directory path for ${label}`,
  )
  assert.ok(
    expectedSha256 && expectedSha256.length > 0,
    `Strict offline mode (WAFFLE_UPSTREAM_ARCHIVE_DIR=${archiveDir}): missing pinned archiveSha256 for ${label}`,
  )
  const candidates = [
    join(archiveDir, `${expectedSha256}.tar.gz`),
    join(archiveDir, `${expectedSha256}.archive`),
    join(archiveDir, `${expectedSha256}-${label}.tar.gz`),
  ]
  const offlinePath = candidates.find((candidate) => existsSync(candidate))
  assert.ok(
    offlinePath,
    `Strict offline mode (WAFFLE_UPSTREAM_ARCHIVE_DIR=${archiveDir}): missing pinned ${label} archive (${expectedSha256})`,
  )
  const actualSha256 = sha256Bytes(readFileSync(offlinePath))
  assert.equal(
    actualSha256,
    expectedSha256,
    `Strict offline mode (WAFFLE_UPSTREAM_ARCHIVE_DIR=${archiveDir}): ${label} archive checksum mismatch`,
  )
  return offlinePath
}

export function extractTarballIntoDir(archivePath: string, targetDir: string): void {
  mkdirSync(targetDir, { recursive: true })
  execFileSync("tar", ["-xzf", archivePath, "--strip-components=1", "-C", targetDir], {
    stdio: "inherit",
  })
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

export interface SourcePinEntry {
  readonly name: string
  readonly repository: string
  readonly revision: string
  /** Set where a new archive digest must give a new source tree even if the revision stays. */
  readonly archiveSha256?: string
}

export interface SourcePinManifest {
  readonly schemaVersion: typeof SOURCE_PIN_SCHEMA_VERSION
  readonly key: string
  readonly pins: readonly SourcePinEntry[]
}

export interface PinnedSourceCacheOptions {
  readonly cacheDir: string
  readonly prefix: string
  readonly pins: readonly SourcePinEntry[]
  readonly populate: (stageDir: string) => void
  readonly onAfterQuarantine?: () => void
  readonly onLockContention?: () => void
}

function canonicalizeSourcePins(pins: readonly SourcePinEntry[]): readonly SourcePinEntry[] {
  const canonical = pins.map(({ name, repository, revision, archiveSha256 }) => ({
    name,
    repository,
    revision,
    archiveSha256,
  }))
  canonical.sort((a, b) => a.name.localeCompare(b.name, "en"))
  return canonical
}

export function computeSourcePinKey(pins: readonly SourcePinEntry[]): string {
  const canonical = canonicalizeSourcePins(pins)
  return sha256String(JSON.stringify({ schemaVersion: SOURCE_PIN_SCHEMA_VERSION, pins: canonical }))
}

export function resolvePinnedSourceCache(
  cacheDir: string,
  prefix: string,
  pins: readonly SourcePinEntry[],
): { readonly key: string; readonly dir: string; readonly pins: readonly SourcePinEntry[] } {
  const canonical = canonicalizeSourcePins(pins)
  const key = computeSourcePinKey(canonical)
  return { key, dir: join(cacheDir, `${prefix}-${key}`), pins: canonical }
}

function isSourcePinEntry(value: unknown): value is SourcePinEntry {
  if (typeof value !== "object" || value === null) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.name === "string" &&
    typeof rec.repository === "string" &&
    typeof rec.revision === "string" &&
    (rec.archiveSha256 === undefined || typeof rec.archiveSha256 === "string")
  )
}

function parseSourcePinManifest(raw: string): SourcePinManifest | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null) return null
  const rec = parsed as Record<string, unknown>
  if (rec.schemaVersion !== SOURCE_PIN_SCHEMA_VERSION) return null
  if (typeof rec.key !== "string" || !Array.isArray(rec.pins)) return null
  if (!rec.pins.every(isSourcePinEntry)) return null
  return {
    schemaVersion: SOURCE_PIN_SCHEMA_VERSION,
    key: rec.key,
    pins: rec.pins,
  }
}

export function isPinnedSourceCacheValid(dir: string, pins: readonly SourcePinEntry[]): boolean {
  const manifestPath = join(dir, SOURCE_PIN_MANIFEST_FILE)
  if (!existsSync(manifestPath)) return false
  const manifest = parseSourcePinManifest(readFileSync(manifestPath, "utf8"))
  if (!manifest) return false
  const canonical = canonicalizeSourcePins(pins)
  const expectedKey = computeSourcePinKey(canonical)
  if (manifest.key !== expectedKey || manifest.pins.length !== canonical.length) return false
  for (let i = 0; i < canonical.length; i += 1) {
    const have = manifest.pins[i]!
    const want = canonical[i]!
    if (
      have.name !== want.name ||
      have.repository !== want.repository ||
      have.revision !== want.revision ||
      have.archiveSha256 !== want.archiveSha256
    ) {
      return false
    }
  }
  return true
}

const CACHE_LOCK_CONFLICT = 42
const CACHE_LOCK_MAX_WAIT_MS = 10_000
const CACHE_LOCK_POLL_MS = 10
const CACHE_LOCK_WAIT_INDEX = 0
const CACHE_LOCK_WAIT_EXPECTED = 0

function sleepSync(ms: number): void {
  Atomics.wait(
    new Int32Array(new SharedArrayBuffer(4)),
    CACHE_LOCK_WAIT_INDEX,
    CACHE_LOCK_WAIT_EXPECTED,
    ms,
  )
}

function acquireCacheLock(fd: number, path: string, onLockContention?: () => void): void {
  const deadline = Date.now() + CACHE_LOCK_MAX_WAIT_MS
  for (;;) {
    // flock locks the open file description shared by its stdin and the publisher's fd.
    const result = spawnSync("flock", ["-n", "-E", String(CACHE_LOCK_CONFLICT), "0"], {
      stdio: [fd, "ignore", "pipe"],
      encoding: "utf8",
    })
    if (result.error) throw result.error
    if (result.status === 0) return
    if (result.status !== CACHE_LOCK_CONFLICT) {
      throw new Error(`Cannot lock source cache ${path}: ${result.signal ?? result.stderr.trim()}`)
    }
    onLockContention?.()
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for source cache lock ${path}`)
    }
    sleepSync(CACHE_LOCK_POLL_MS)
  }
}

function publishStagedSourceDir(
  cacheDir: string,
  prefix: string,
  stageDir: string,
  targetDir: string,
  pins: readonly SourcePinEntry[],
  onAfterQuarantine?: () => void,
  onLockContention?: () => void,
): void {
  // Keep the lock file in place so waiters and newcomers always lock the same inode.
  const lockPath = `${targetDir}.lock`
  const fd = openSync(lockPath, "a")
  try {
    acquireCacheLock(fd, lockPath, onLockContention)
    if (isPinnedSourceCacheValid(targetDir, pins)) {
      rmSync(stageDir, { recursive: true, force: true })
      return
    }
    if (existsSync(targetDir)) {
      const staleDir = mkdtempSync(join(cacheDir, `.${prefix}-stale-`))
      rmSync(staleDir, { recursive: true, force: true })
      renameSync(targetDir, staleDir)
      rmSync(staleDir, { recursive: true, force: true })
      onAfterQuarantine?.()
    }
    renameSync(stageDir, targetDir)
  } finally {
    closeSync(fd)
  }
}

export function ensureAtomicPinnedSourceCache(options: PinnedSourceCacheOptions): string {
  const { key, dir, pins } = resolvePinnedSourceCache(
    options.cacheDir,
    options.prefix,
    options.pins,
  )
  if (isPinnedSourceCacheValid(dir, pins)) return dir

  mkdirSync(options.cacheDir, { recursive: true })
  const stageDir = mkdtempSync(join(options.cacheDir, `.${options.prefix}-${key.slice(0, 12)}-`))
  try {
    options.populate(stageDir)
    const manifest: SourcePinManifest = {
      schemaVersion: SOURCE_PIN_SCHEMA_VERSION,
      key,
      pins,
    }
    writeFileSync(
      join(stageDir, SOURCE_PIN_MANIFEST_FILE),
      `${JSON.stringify(manifest, null, 2)}\n`,
    )
    assert.ok(
      isPinnedSourceCacheValid(stageDir, pins),
      `Staged source cache manifest validation failed in ${stageDir}`,
    )
    publishStagedSourceDir(
      options.cacheDir,
      options.prefix,
      stageDir,
      dir,
      pins,
      options.onAfterQuarantine,
      options.onLockContention,
    )
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true })
    throw error
  }
  return dir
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

export function verifyArchiveNoEmscriptenSymbols(
  sdkPath: string,
  archivePath: string,
  label: string,
): void {
  const llvmNm = join(sdkPath, "bin/llvm-nm")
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
}

export function verifySingleThreadedArchiveHygiene(
  sdkPath: string,
  archivePath: string,
  label: string,
): void {
  verifyArchiveNoEmscriptenSymbols(sdkPath, archivePath, label)
  const llvmObjdump = join(sdkPath, "bin/llvm-objdump")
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
