import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  releaseDownload,
  runtimeBuildInputs,
  stageProgram,
  wasiSysrootCommand,
  WASI_THREADS_TARGET,
  type WasiBuildRecipe,
} from "@waffle-os/runtime/tooling"
import { cPathMap } from "../../../tools/offline/build-paths.ts"
import {
  findLinkedRoute,
  guestVerification,
  verifyLinkedInventoryArtifacts,
} from "../../../tools/linked-artifacts.ts"
import { familyUpstream, verifyCompiledNotices } from "../../../tools/notices/compiled-sources.ts"
import { programBuildConfiguration } from "../../../tools/threads/program-stack.ts"
import { FAMILY, GIT_PROGRAM_ID } from "../../../tools/release-schema.ts"
import { readPinnedUpstreamArchive } from "../../../tools/runtime-bootstrap.ts"
import {
  NATIVE_TARGET,
  readStaticLibraryLock,
  STATIC_LIBRARY,
  type StaticLibraryTarget,
} from "../../../tools/static-libraries.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { ensureStaticLibraries } from "../../static-libs/scripts/static-libs.ts"
import { emitGitWasiNotices, emitSourceLockCopy } from "./notices.ts"

export const gitWasiPackageRoot = resolve(import.meta.dirname, "..")
export const monorepoRoot = resolve(gitWasiPackageRoot, "../..")
const sourceKey = createHash("sha256").update(JSON.stringify(lock)).digest("hex")
export const gitSourcesRoot = resolve(gitWasiPackageRoot, ".sources", sourceKey)
export const gitUpstreamDir = resolve(gitSourcesRoot, "git")
export const gitTargetDir = ".build/git-wasi"
export const gitReleaseDir = resolve(monorepoRoot, gitTargetDir, WASI_THREADS_TARGET, "release")
export const nativeGitBinary = resolve(gitWasiPackageRoot, ".build/native/git")
const gitRoute = findLinkedRoute("git-wasi", "git", WASI_THREADS_TARGET)!
export const gitStartupRouteId = gitRoute.id

const MAX_MEMORY_BYTES = 268_435_456
const BUILD_PARALLELISM = "8"
const DEFAULT_TIMEOUT_SECONDS = 600
const DOWNLOAD_TIMEOUT_MS = 180_000

export const gitWasiRecipe = {
  root: monorepoRoot,
  target: WASI_THREADS_TARGET,
  waffle: runtimeBuildInputs().root,
} satisfies WasiBuildRecipe

export type CommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
  options?: { readonly env?: NodeJS.ProcessEnv; readonly timeoutSeconds?: number },
) => Buffer

/** Headers and archive directory of the zlib Git links. */
export interface LinkedZlib {
  readonly includeDir: string
  readonly libDir: string
}

export interface GitWasiBuildOptions {
  readonly recipe?: WasiBuildRecipe
  readonly releaseDir?: string
  readonly gitSourceDir?: string
  readonly zlib?: () => Promise<LinkedZlib>
  readonly prepare?: () => Promise<void>
  readonly execute?: CommandRunner
  readonly verify?: (wasmPath: string, sdk: string) => void
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function scratchBase(): string {
  return (
    process.env.GIT_WASI_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir()
  )
}

/** Git's Makefile sorts the lists it generates, and their order must not follow the machine's language. */
function makeEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: "C", TMPDIR: scratchBase() }
}

function executeBounded(
  command: string,
  args: readonly string[],
  cwd: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutSeconds?: number } = {},
): Buffer {
  const timeout = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS
  return execFileSync("timeout", ["--kill-after=2s", `${timeout}s`, command].concat(args), {
    cwd,
    env: options.env ?? { ...process.env, TMPDIR: scratchBase() },
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 32 * 1024 * 1024,
  })
}

export function gitSourceIdentity(): string {
  assert.equal(lock.patches.length, 0, "git-wasi must carry zero upstream source patches")
  return createHash("sha256")
    .update(lock.upstream.git.commit)
    .update(lock.upstream.git.archiveSha256)
    .digest("hex")
}

/** The shared zlib from packages/static-libs, built or reused by exact-input key. */
async function sharedZlib(target: StaticLibraryTarget): Promise<LinkedZlib> {
  const zlib = (await ensureStaticLibraries([STATIC_LIBRARY.ZLIB], target)).get(STATIC_LIBRARY.ZLIB)
  assert.ok(zlib, "packages/static-libs did not install zlib")
  return zlib
}

function zlibPin() {
  return readStaticLibraryLock(monorepoRoot)[STATIC_LIBRARY.ZLIB]
}

export async function downloadVerified(
  url: string,
  expectedBytes: number,
  expectedSha256: string,
  label: string,
): Promise<Uint8Array> {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    return readPinnedUpstreamArchive(archiveDir, {
      sha256: expectedSha256,
      bytes: expectedBytes,
      label,
    })
  }
  const response = await releaseDownload(url, { timeoutMs: DOWNLOAD_TIMEOUT_MS })
  assert.ok(response.ok, `${label} archive download failed: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(bytes.length, expectedBytes, `${label} archive size mismatch`)
  assert.equal(sha256Hex(bytes), expectedSha256, `${label} archive SHA-256 mismatch`)
  return bytes
}

function checkExtractedLicenses(gitDir = gitUpstreamDir): void {
  assert.equal(
    sha256Hex(readFileSync(resolve(gitDir, "COPYING"))),
    lock.upstream.git.licenseSha256,
    "Git COPYING checksum mismatch",
  )
  assert.equal(
    sha256Hex(readFileSync(resolve(gitWasiPackageRoot, lock.upstream.git.licensePath))),
    lock.upstream.git.licenseSha256,
    "Tracked LICENSE.git checksum mismatch",
  )
  verifyCompiledNotices(familyUpstream(FAMILY.GIT_WASI), {
    pin: lock.upstream.git.archiveSha256,
    root: gitDir,
  })
}

function verifyPublishedSources(sourcesRoot: string, identity: string): void {
  const receiptPath = resolve(sourcesRoot, ".waffle-source")
  const gitDir = resolve(sourcesRoot, "git")
  assert.equal(readFileSync(receiptPath, "utf8"), identity, "git-wasi source receipt mismatch")
  assert.ok(existsSync(gitDir), "Missing prepared Git source directory")
  checkExtractedLicenses(gitDir)
}

export async function prepareGitSources(): Promise<void> {
  const identity = gitSourceIdentity()
  const receiptPath = resolve(gitSourcesRoot, ".waffle-source")
  if (existsSync(receiptPath)) {
    verifyPublishedSources(gitSourcesRoot, identity)
    return
  }
  assert.ok(!existsSync(gitSourcesRoot), `Unverified source directory present: ${gitSourcesRoot}`)

  const gitBytes = await downloadVerified(
    lock.upstream.git.archive,
    lock.upstream.git.archiveBytes,
    lock.upstream.git.archiveSha256,
    "Git",
  )

  const sourcesParent = dirname(gitSourcesRoot)
  mkdirSync(sourcesParent, { recursive: true })
  const stage = mkdtempSync(resolve(sourcesParent, ".stage-"))
  let published = false
  try {
    const gitTarball = resolve(stage, "git.tar.xz")
    const gitStage = resolve(stage, "git")
    writeFileSync(gitTarball, gitBytes)
    mkdirSync(gitStage)
    executeBounded("tar", ["-xJf", gitTarball, "--strip-components=1", "-C", gitStage], stage)
    rmSync(gitTarball, { force: true })
    checkExtractedLicenses(gitStage)
    writeFileSync(resolve(stage, ".waffle-source"), identity)
    // Publish the validated git/ and receipt atomically as one directory rename.
    renameSync(stage, gitSourcesRoot)
    published = true
  } finally {
    if (!published) rmSync(stage, { recursive: true, force: true })
  }
}

const COMMON_GIT_MAKE_KNOBS: readonly string[] = [
  "prefix = /usr",
  "NO_RUST = YesPlease",
  "NO_OPENSSL = YesPlease",
  "NO_CURL = YesPlease",
  "NO_EXPAT = YesPlease",
  "NO_PERL = YesPlease",
  "NO_PYTHON = YesPlease",
  "NO_TCLTK = YesPlease",
  "NO_GETTEXT = YesPlease",
  "PTHREAD_CFLAGS = -pthread",
  "PTHREAD_LIBS = -lpthread",
  "NO_INSTALL_HARDLINKS = YesPlease",
]

const WASI_GIT_MAKE_KNOBS: readonly string[] = COMMON_GIT_MAKE_KNOBS.concat([
  // The WASI converter writes UTF-16 and UTF-32 without a byte order mark. Git supplies it.
  "ICONV_OMITS_BOM = YesPlease",
  "NO_MMAP = YesPlease",
  "NO_REGEX = NeedsStartEnd",
  "NO_IPV6 = YesPlease",
  "NO_INITGROUPS = YesPlease",
  "HAVE_DEV_TTY = YesPlease",
  "HAVE_CLOCK_GETTIME = YesPlease",
  "HAVE_CLOCK_MONOTONIC = YesPlease",
  "HAVE_GETDELIM = YesPlease",
  "HAVE_ALLOCA_H = YesPlease",
  "CSPRNG_METHOD = arc4random",
])

const WASI_UNAME_OVERRIDES: readonly string[] = [
  "uname_S=WASI",
  "uname_M=wasm32",
  "uname_O=WASI",
  "uname_R=1",
  "uname_P=wasm32",
  "uname_V=1",
]

export function formatWasiConfigMak(options: {
  readonly linker: string
  readonly sdk: string
  readonly sysroot: string
  readonly cFlags: readonly string[]
  readonly cLinkFlags: readonly string[]
  readonly zlibIncludeDir: string
  readonly zlibLibDir: string
  readonly gitBuildDir: string
}): string {
  assert.ok(
    options.cFlags.includes("-D_WAFFLE_CONTINUATION_FORK"),
    "git-wasi must compile with -D_WAFFLE_CONTINUATION_FORK",
  )
  assert.ok(
    options.cLinkFlags.some((flag) => flag.endsWith("waffle-process.o")),
    "git-wasi must link waffle-process.o",
  )
  assert.ok(
    options.cLinkFlags.some((flag) => flag.endsWith("waffle-continuation-fork.o")),
    "git-wasi must link waffle-continuation-fork.o",
  )
  const cflags = [
    "-Oz",
    cPathMap(options.gitBuildDir, "git"),
    "-D_WASI_EMULATED_PROCESS_CLOCKS",
    `-I${options.zlibIncludeDir}`,
  ]
    .concat(options.cFlags)
    .join(" ")
  const ldflags = [
    `-L${options.zlibLibDir}`,
    `-Wl,--import-memory,--shared-memory,--export-memory,--max-memory=${MAX_MEMORY_BYTES}`,
    "-lwasi-emulated-process-clocks",
  ]
    .concat(options.cLinkFlags)
    .join(" ")
  return [
    `CC = ${options.linker} --target=${WASI_THREADS_TARGET} --sysroot=${options.sysroot}`,
    `AR = ${resolve(options.sdk, "bin/llvm-ar")}`,
    `CFLAGS = ${cflags}`,
    `LDFLAGS = ${ldflags}`,
  ]
    .concat(WASI_GIT_MAKE_KNOBS)
    .join("\n")
    .concat("\n")
}

function defaultVerifyWasiGit(wasmPath: string, sdk: string): void {
  verifyLinkedInventoryArtifacts([{ routeId: gitStartupRouteId, wasmPath }], { sdk })
}

export async function buildNativeOracle(): Promise<string> {
  await prepareGitSources()
  const base = scratchBase()
  mkdirSync(base, { recursive: true })
  const work = mkdtempSync(resolve(base, "waffle-git-native-"))
  try {
    const zlib = await sharedZlib(NATIVE_TARGET)
    const gitWork = resolve(work, "git")
    cpSync(gitUpstreamDir, gitWork, { recursive: true })
    const configMak = [
      `CFLAGS = -O2 -I${zlib.includeDir}`,
      `LDFLAGS = -L${zlib.libDir}`,
      "FSMONITOR_DAEMON_BACKEND =",
      "FSMONITOR_OS_SETTINGS =",
    ]
      .concat(COMMON_GIT_MAKE_KNOBS)
      .join("\n")
      .concat("\n")
    writeFileSync(resolve(gitWork, "config.mak"), configMak)
    executeBounded("make", ["-C", gitWork, `-j${BUILD_PARALLELISM}`, "git"], work, {
      env: makeEnvironment(),
    })
    const built = resolve(gitWork, "git")
    assert.ok(existsSync(built), `Native Git binary missing: ${built}`)
    mkdirSync(dirname(nativeGitBinary), { recursive: true })
    const stagedNative = `${nativeGitBinary}.tmp-${process.pid}`
    try {
      copyFileSync(built, stagedNative)
      renameSync(stagedNative, nativeGitBinary)
    } catch (error) {
      rmSync(stagedNative, { force: true })
      throw error
    }
    writeFileSync(
      `${nativeGitBinary}.json`,
      JSON.stringify(
        {
          gitVersion: lock.upstream.git.version,
          gitCommit: lock.upstream.git.commit,
          zlibVersion: zlibPin().version,
          executableSha256: sha256Hex(readFileSync(nativeGitBinary)),
          compiler: executeBounded("cc", ["--version"], work).toString("utf8").split("\n")[0],
        },
        null,
        2,
      ) + "\n",
    )
    return nativeGitBinary
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export async function buildWasiGit(options: GitWasiBuildOptions = {}): Promise<{
  readonly guest: string
  readonly sdk: string
  readonly identity: string
  readonly sysroot: string
  readonly processObject: string
  readonly forkObject: string
  readonly socketsObject: string
  readonly linker: string
}> {
  const recipe = options.recipe ?? gitWasiRecipe
  assert.equal(recipe.target, gitRoute.target, "Git requires the threads target")
  await (options.prepare ?? prepareGitSources)()
  const execute = options.execute ?? executeBounded
  const verify = options.verify ?? defaultVerifyWasiGit
  const gitSource = options.gitSourceDir ?? gitUpstreamDir
  const config = programBuildConfiguration(recipe, {
    profile: true,
    forkProfile: gitRoute.forkProfile,
    sockets: true,
  })
  const [sysrootCmd, sysrootArgs] = wasiSysrootCommand(recipe)
  execute(sysrootCmd, sysrootArgs, recipe.root)
  const zlib = await (options.zlib ?? (() => sharedZlib(WASI_THREADS_TARGET)))()

  const base = scratchBase()
  mkdirSync(base, { recursive: true })
  const work = mkdtempSync(resolve(base, "waffle-git-wasi-"))
  try {
    const gitWork = resolve(work, "git")
    cpSync(gitSource, gitWork, { recursive: true })
    writeFileSync(
      resolve(gitWork, "config.mak"),
      formatWasiConfigMak({
        linker: config.linker,
        sdk: config.sdk,
        sysroot: config.sysroot,
        cFlags: config.cFlags,
        cLinkFlags: config.cLinkFlags,
        zlibIncludeDir: zlib.includeDir,
        zlibLibDir: zlib.libDir,
        gitBuildDir: gitWork,
      }),
    )
    execute(
      "make",
      ["-C", gitWork, `-j${BUILD_PARALLELISM}`, "git"].concat(WASI_UNAME_OVERRIDES),
      work,
      { env: makeEnvironment() },
    )

    const built = resolve(gitWork, "git")
    assert.ok(existsSync(built), `WASI Git binary missing: ${built}`)
    const guest = resolve(options.releaseDir ?? gitReleaseDir, "git.wasm")
    mkdirSync(dirname(guest), { recursive: true })
    copyFileSync(built, guest)
    verify(guest, config.sdk)
    return {
      guest,
      sdk: config.sdk,
      identity: config.identity,
      sysroot: config.sysroot,
      processObject: config.processObject,
      forkObject: config.forkObject,
      socketsObject: config.socketsObject,
      linker: config.linker,
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export async function stageGitWasi(built: Awaited<ReturnType<typeof buildWasiGit>>) {
  const distDir = resolve(gitWasiPackageRoot, "dist")
  mkdirSync(distDir, { recursive: true })
  const destination = resolve(distDir, "git.wasm")
  const derivation = await withPinnedProgramPreparation((prepare) =>
    stageProgram(
      built.guest,
      destination,
      {
        sdk: built.sdk,
        ...guestVerification(gitRoute),
      },
      undefined,
      {
        prepare: prepare(GIT_PROGRAM_ID),
        emitReferences: false,
        ...(process.env.WASM_OPT ? { optimizerExecutable: process.env.WASM_OPT } : {}),
      },
    ),
  )
  const raw = readFileSync(built.guest)
  const final = readFileSync(destination)
  const brotli = readFileSync(`${destination}.br`)
  const gzip = readFileSync(`${destination}.gz`)
  const receipt = {
    schemaVersion: 2,
    gitVersion: lock.upstream.git.version,
    gitCommit: lock.upstream.git.commit,
    gitArchiveSha256: lock.upstream.git.archiveSha256,
    zlibVersion: zlibPin().version,
    zlibArchiveSha256: zlibPin().archiveSha256,
    patches: lock.patches,
    libcRecipeIdentity: built.identity,
    libcSha256: sha256Hex(
      readFileSync(resolve(built.sysroot, "lib", WASI_THREADS_TARGET, "libc.a")),
    ),
    processObjectSha256: sha256Hex(readFileSync(built.processObject)),
    forkObjectSha256: sha256Hex(readFileSync(built.forkObject)),
    socketsObjectSha256: sha256Hex(readFileSync(built.socketsObject)),
    raw: { bytes: raw.length, sha256: sha256Hex(raw) },
    final: { bytes: final.length, sha256: sha256Hex(final) },
    brotli: { bytes: brotli.length, sha256: sha256Hex(brotli) },
    gzip: { bytes: gzip.length, sha256: sha256Hex(gzip) },
    operation: derivation.operation,
    transformer: derivation.transformer,
    compiler: executeBounded(built.linker, ["--version"], gitWasiPackageRoot)
      .toString("utf8")
      .split("\n")[0],
  }
  writeFileSync(resolve(distDir, "git.sizes.json"), JSON.stringify(receipt, null, 2) + "\n")
  emitGitWasiNotices()
  emitSourceLockCopy()
  return receipt
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mode = process.argv[2]
  assert.ok(mode === undefined || mode === "--prepare" || mode === "--native")
  if (mode === "--prepare") await prepareGitSources()
  else if (mode === "--native") console.log(await buildNativeOracle())
  else console.log(JSON.stringify(await stageGitWasi(await buildWasiGit()), null, 2))
}
