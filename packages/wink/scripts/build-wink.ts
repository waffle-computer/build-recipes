import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { availableParallelism } from "node:os"
import { basename, dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { constants as zlibConstants, gunzipSync } from "node:zlib"
import { WASI_THREADS_TARGET, wasiTarget, type WasiTarget } from "@waffle-os/runtime/tooling"
import { CHECKOUT_PATH_MAP } from "../../../tools/offline/build-paths.ts"
import {
  builtLibraryNotices,
  installLibraryNotices,
  libraryNoticesPath,
  licenseFileSection,
  noticeToolDigest,
} from "../../../tools/notices/installed-notices.ts"
import { ninjaBuildSources } from "../../../tools/notices/ninja-sources.ts"
import {
  ALL_WINK_TARGETS,
  buildRoot,
  cloneDirectoryTree,
  ensureAtomicPinnedSourceCache,
  ensureCppWasiConfig,
  extractTarballIntoDir,
  fileByteSize,
  isStampCurrent,
  packageRoot,
  resolveNinjaPath,
  resolveOfflineArchive,
  resolveSourceCacheDir,
  runtimePackageRoot,
  sha256File,
  sha256String,
  sourcesLock,
  verifyArchiveNoEmscriptenSymbols,
  verifySingleThreadedArchiveHygiene,
  WASI_THREADS_COMPILE_FLAGS,
  wasiLibcPinFile,
  winkOutDirForTarget,
  writeStamp,
  type SourcePinEntry,
  type SysrootInstaller,
} from "./common.ts"
import {
  buildTint,
  getTintSourcePins,
  verifyOfflineTintPreflight,
  type BuiltTintArtifact,
  type TintUpstreamPins,
} from "./build-tint.ts"

const MESA_SOURCE_CACHE_PREFIX = "mesa-wink"
const LOCAL_MESA_REF = "/work/projects/mesa-waffle"
const MESON_VENV_PACKAGES = ["meson>=1.4,<2", "mako>=1.1", "pyyaml>=6.0", "packaging>=21"] as const
const GIT_ARCHIVE_MAX_BUFFER_BYTES = 512 * 1024 * 1024
/** Compressed bytes that hold the start of a tar, where `git archive` writes the commit id. */
const ARCHIVE_HEAD_BYTES = 64 * 1024
const WINK_BUILD_ID_PREFIX = "wink-"
const WINK_BUILD_ID_HEX_CHARS = 16
type WinkUpstreams = typeof sourcesLock.upstreams
const WINK_WAFFLE_SOURCES = [
  "src/wink_waffle.c",
  "src/wink_wgsl_cache.c",
  "src/wink_mip_centre.c",
] as const
/** Included by Mesa's gex_wgpu driver and by the sources above. */
const WINK_WAFFLE_HEADERS = ["wink_waffle.h", "wink_mip_centre.h"] as const

export const WINK_NOTICES_LIBRARY = "wink"
/** Mesa's bin/git_sha1_gen.py shortens the commit to this many characters. */
const MESA_VERSION_COMMIT_CHARS = 10
const packageLicenseFile = join(packageRoot, "LICENSE")

const WINK_MESA_WHOLE_ARCHIVE = "src/gallium/targets/wink-wasm/libwink_api.a"
const WINK_MESA_ARCHIVES = [
  "src/mesa/glapi/shared-glapi/libglapi.a",
  "src/util/libmesa_util.a",
  "src/util/libmesa_util_simd.a",
  "src/util/blake3/libblake3.a",
  "src/c11/impl/libmesa_util_c11.a",
  "src/gallium/auxiliary/libgallium.a",
  "src/compiler/nir/libnir.a",
  "src/compiler/libcompiler.a",
  "src/mesa/libmesa.a",
  "src/compiler/glsl/libglsl.a",
  "src/compiler/glsl/glcpp/libglcpp.a",
  "src/compiler/spirv/libvtn.a",
  "src/gallium/drivers/gex_wgpu/libgex_wgpu.a",
  "src/wink/compiler/libwink_compiler.a",
  "src/util/libxmlconfig.a",
] as const

export interface BuiltWinkArtifact {
  readonly target: WasiTarget
  readonly outDir: string
  readonly libWinkPath: string
  readonly libWinkTintPath: string
  readonly includeDir: string
  readonly winkBytes: number
  readonly tintBytes: number
  readonly tint: BuiltTintArtifact
}

export interface EnsureMesonVenvOptions {
  readonly runProvision?: (venvDir: string, pythonBin: string) => void
}

export function ensureMesonVenv(options: EnsureMesonVenvOptions = {}): {
  readonly mesonBin: string
  readonly venvBinDir: string
} {
  const venvDir = join(resolveSourceCacheDir(), "meson-venv")
  const mesonBin = join(venvDir, "bin/meson")
  const pythonBin = join(venvDir, "bin/python")
  const check = existsSync(mesonBin)
    ? spawnSync(pythonBin, ["-c", "import mako, yaml, packaging, mesonbuild"], { stdio: "ignore" })
    : { status: 1 }
  if (check.status === 0) {
    return { mesonBin, venvBinDir: join(venvDir, "bin") }
  }
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  assert.equal(
    archiveDir,
    undefined,
    `Strict offline mode (WAFFLE_UPSTREAM_ARCHIVE_DIR=${archiveDir}): missing pre-populated meson venv at ${venvDir}`,
  )
  mkdirSync(dirname(venvDir), { recursive: true })
  if (options.runProvision) {
    options.runProvision(venvDir, pythonBin)
  } else {
    execFileSync("uv", ["venv", "--clear", venvDir], { stdio: "inherit" })
    execFileSync(
      "uv",
      ["pip", "install", "--python", pythonBin].concat(Array.from(MESON_VENV_PACKAGES)),
      { stdio: "inherit" },
    )
  }
  assert.ok(existsSync(mesonBin), `Expected meson binary at ${mesonBin}`)
  return { mesonBin, venvBinDir: join(venvDir, "bin") }
}

function readArchiveHead(archivePath: string): Buffer {
  const head = Buffer.alloc(ARCHIVE_HEAD_BYTES)
  const file = openSync(archivePath, "r")
  try {
    return head.subarray(0, readSync(file, head))
  } finally {
    closeSync(file)
  }
}

/** What `git get-tar-commit-id` exits with, and nothing on stderr, when a tar records no commit. */
const NO_COMMIT_ID_STATUS = 1

/** The commit `git archive` recorded in a tarball, or an empty string if there is none. */
function readArchiveCommitId(archivePath: string): string {
  const tarHead = gunzipSync(readArchiveHead(archivePath), {
    finishFlush: zlibConstants.Z_SYNC_FLUSH,
  })
  const result = spawnSync("git", ["get-tar-commit-id"], { input: tarHead, encoding: "utf8" })
  assert.ifError(result.error)
  const diagnostic = result.stderr.trim()
  const namesNoCommit = result.status === NO_COMMIT_ID_STATUS && diagnostic.length === 0
  assert.ok(
    result.status === 0 || namesNoCommit,
    `git get-tar-commit-id failed on ${archivePath} (exit status ${result.status}): ${diagnostic}`,
  )
  return result.stdout.trim()
}

/**
 * The digest only proves that the archive is the pinned file. Builds and caches are named after the
 * pinned revision, so the archive must also be of that commit.
 */
function resolveMesaArchive(archiveDir: string, pin: MesaUpstreamPin): string {
  const archivePath = resolveOfflineArchive(archiveDir, "mesa-wink", pin.archiveSha256)
  const commitId = readArchiveCommitId(archivePath)
  assert.ok(
    commitId.length > 0,
    `Strict offline mode (WAFFLE_UPSTREAM_ARCHIVE_DIR=${archiveDir}): mesa-wink archive ${archivePath} names no commit, expected ${pin.revision}`,
  )
  assert.equal(
    commitId,
    pin.revision,
    `Strict offline mode (WAFFLE_UPSTREAM_ARCHIVE_DIR=${archiveDir}): mesa-wink archive is of commit ${commitId}, but the pinned revision is ${pin.revision}`,
  )
  return archivePath
}

function populateMesaSourceDir(mesaDir: string, pin: MesaUpstreamPin): void {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    extractTarballIntoDir(resolveMesaArchive(archiveDir, pin), mesaDir)
    return
  }

  const hasLocalRef =
    existsSync(join(LOCAL_MESA_REF, ".git")) &&
    spawnSync("git", ["-C", LOCAL_MESA_REF, "cat-file", "-e", `${pin.revision}^{commit}`], {
      stdio: "ignore",
    }).status === 0

  if (hasLocalRef) {
    /* Read-only export from the local clone, which may hold a commit that is not pushed yet. */
    const tar = execFileSync(
      "git",
      ["-C", LOCAL_MESA_REF, "archive", "--format=tar", pin.revision],
      {
        maxBuffer: GIT_ARCHIVE_MAX_BUFFER_BYTES,
      },
    )
    execFileSync("tar", ["-xf", "-", "-C", mesaDir], {
      input: tar,
      stdio: ["pipe", "inherit", "inherit"],
    })
    return
  }

  execFileSync("git", ["-C", mesaDir, "init", "-q"], { stdio: "inherit" })
  execFileSync(
    "git",
    ["-C", mesaDir, "fetch", "-q", "--depth", "1", pin.repository, pin.revision],
    {
      stdio: "inherit",
    },
  )
  execFileSync("git", ["-C", mesaDir, "checkout", "-q", "FETCH_HEAD"], { stdio: "inherit" })
}

export interface MesaUpstreamPin {
  readonly repository: string
  readonly revision: string
  readonly archive?: string
  readonly archiveSha256: string
}

export interface EnsureMesaSourceCacheOptions {
  readonly cacheDir?: string
  readonly pin?: MesaUpstreamPin
  readonly populate?: (stageDir: string, pin: MesaUpstreamPin) => void
}

/**
 * The identity of the Mesa source in the source cache, the Wink build id and the library stamp. A
 * corrected archive digest gives a new one, so nothing made from the wrong archive is used again.
 */
export function getMesaSourcePins(
  pin: MesaUpstreamPin = sourcesLock.upstreams.mesaWink,
): readonly SourcePinEntry[] {
  const { repository, revision, archiveSha256 } = pin
  return [{ name: "mesaWink", repository, revision, archiveSha256 }]
}

export function ensureMesaSourceCache(options: EnsureMesaSourceCacheOptions = {}): string {
  const pin = options.pin ?? sourcesLock.upstreams.mesaWink
  const cacheDir = options.cacheDir ?? resolveSourceCacheDir()
  const populate =
    options.populate ??
    ((stageDir: string, targetPin: MesaUpstreamPin) => populateMesaSourceDir(stageDir, targetPin))
  return ensureAtomicPinnedSourceCache({
    cacheDir,
    prefix: MESA_SOURCE_CACHE_PREFIX,
    pins: getMesaSourcePins(pin),
    populate: (stageDir) => populate(stageDir, pin),
  })
}

function stageWebGpuIncludeRoot(): string {
  const root = join(buildRoot, "webgpu-headers")
  const webgpuInclude = join(root, "webgpu/include/webgpu")
  const cppInclude = join(root, "webgpu_cpp/include")
  mkdirSync(webgpuInclude, { recursive: true })
  mkdirSync(cppInclude, { recursive: true })
  copyFileSync(
    join(runtimePackageRoot, "browser/gpu/upstream/webgpu.h"),
    join(webgpuInclude, "webgpu.h"),
  )
  for (const header of WINK_WAFFLE_HEADERS) {
    copyFileSync(join(packageRoot, "include", header), join(root, "webgpu/include", header))
  }
  return root
}

function quoteMesonList(items: readonly string[]): string {
  return `[${items.map((item) => `'${item.replace(/'/g, "\\'")}'`).join(", ")}]`
}

function writeWasiCrossFile(
  crossPath: string,
  sdkPath: string,
  sysrootPath: string,
  targetTriple: WasiTarget,
  compileFlags: readonly string[],
  winkBuildId: string,
): void {
  const isThreaded = targetTriple === WASI_THREADS_TARGET
  const threadFlags: readonly string[] = isThreaded ? WASI_THREADS_COMPILE_FLAGS : []
  const baseArgs = [
    `--target=${targetTriple}`,
    `--sysroot=${sysrootPath}`,
    "-D_GNU_SOURCE",
    "-D_POSIX_C_SOURCE=200809L",
    "-D_WASI_EMULATED_MMAN",
    "-D_WASI_EMULATED_SIGNAL",
    "-D_WASI_EMULATED_PROCESS_CLOCKS",
    "-D_WASI_EMULATED_GETPID",
    `-DGEX_TINT_ID="${winkBuildId}"`,
    CHECKOUT_PATH_MAP,
  ].concat(compileFlags, threadFlags)
  const cppArgs = baseArgs.concat("-fno-exceptions", "-fno-rtti")
  const linkArgs = [
    `--target=${targetTriple}`,
    `--sysroot=${sysrootPath}`,
    "-Wl,-mllvm,-wasm-enable-sjlj",
    "-Wl,-mllvm,-wasm-use-legacy-eh=false",
    "--no-wasm-opt",
  ].concat(isThreaded ? ["-pthread"] : [])
  const content = [
    "[binaries]",
    `c = '${join(sdkPath, "bin/clang")}'`,
    `cpp = '${join(sdkPath, "bin/clang++")}'`,
    `ar = '${join(sdkPath, "bin/llvm-ar")}'`,
    `ranlib = '${join(sdkPath, "bin/llvm-ranlib")}'`,
    `strip = '${join(sdkPath, "bin/llvm-strip")}'`,
    "pkg-config = 'false'",
    "",
    "[host_machine]",
    "system = 'wasi'",
    "cpu_family = 'wasm32'",
    "cpu = 'wasm32'",
    "endian = 'little'",
    "",
    "[properties]",
    "needs_exe_wrapper = true",
    "",
    "[built-in options]",
    `c_args = ${quoteMesonList(baseArgs)}`,
    `cpp_args = ${quoteMesonList(cppArgs)}`,
    `c_link_args = ${quoteMesonList(linkArgs)}`,
    `cpp_link_args = ${quoteMesonList(linkArgs)}`,
    "",
  ].join("\n")
  mkdirSync(dirname(crossPath), { recursive: true })
  writeFileSync(crossPath, content)
}

/**
 * Names the SPIR-V to WGSL translator this recipe builds: every pinned source
 * Tint and gex are made from, and every Tint patch. gex refuses WGSL cache blobs from any
 * other id, and the cache file name carries it.
 */
export function computeWinkBuildId(upstreams: WinkUpstreams = sourcesLock.upstreams): string {
  const digest = sha256String(
    JSON.stringify({
      tint: getTintSourcePins(upstreams),
      tintPatches: upstreams.dawn.patches.map((relPath) => sha256File(join(packageRoot, relPath))),
      mesaWink: getMesaSourcePins(upstreams.mesaWink),
    }),
  )
  return `${WINK_BUILD_ID_PREFIX}${digest.slice(0, WINK_BUILD_ID_HEX_CHARS)}`
}

function computeWinkBuildKey(
  target: WasiTarget,
  sdkPath: string,
  sysrootPath: string,
  compileFlags: readonly string[],
  tint: BuiltTintArtifact,
): string {
  return sha256String(
    JSON.stringify({
      target,
      mesaWink: getMesaSourcePins(sourcesLock.upstreams.mesaWink),
      license: sourcesLock.upstreams.mesaWink.license,
      licenseTexts: sourcesLock.upstreams.mesaWink.licenseTexts,
      portedLicenses: sourcesLock.upstreams.mesaWink.portedLicenses,
      unshippedNotices: sourcesLock.upstreams.mesaWink.unshippedNotices,
      packageLicense: sha256File(packageLicenseFile),
      script: sha256File(import.meta.filename),
      noticeTool: noticeToolDigest(),
      winkWaffleSources: WINK_WAFFLE_SOURCES.map((relPath) =>
        sha256File(join(packageRoot, relPath)),
      ),
      winkWaffleHeaders: WINK_WAFFLE_HEADERS.map((header) =>
        sha256File(join(packageRoot, "include", header)),
      ),
      waffleWebGpuH: sha256File(join(packageRoot, "../webgpu-sdk/include/waffle_webgpu.h")),
      runtimeWebGpuH: sha256File(join(runtimePackageRoot, "browser/gpu/upstream/webgpu.h")),
      wasiLibcPinHash: sha256File(wasiLibcPinFile),
      winkBuildId: computeWinkBuildId(),
      pathMap: CHECKOUT_PATH_MAP,
      sdkPath,
      sysrootPath,
      compileFlags,
      tintHash: sha256File(tint.libWinkTintPath),
    }),
  )
}

/** Mesa's license texts and the notice comments of its archives' sources and the headers. */
function installWinkNotices(
  ninja: string,
  buildDir: string,
  sourceDir: string,
  outDir: string,
): void {
  const outputs = [WINK_MESA_WHOLE_ARCHIVE].concat(WINK_MESA_ARCHIVES)
  installLibraryNotices(
    outDir,
    WINK_NOTICES_LIBRARY,
    [licenseFileSection("@waffle-os/wink", packageLicenseFile)].concat(
      builtLibraryNotices({
        name: "mesa-wink",
        packageRoot,
        upstreams: [{ name: "mesa-wink", ...sourcesLock.upstreams.mesaWink }],
        sourceDir,
        buildDir,
        includeDir: join(outDir, "include"),
        ...ninjaBuildSources({ ninja, buildDir, sourceDir, outputs }),
      }),
    ),
  )
}

export interface WinkPreflightPins extends TintUpstreamPins {
  readonly mesaWink: MesaUpstreamPin
}

export function verifyOfflineWinkPreflight(
  archiveDir: string,
  target: WasiTarget,
  upstreams: WinkPreflightPins = sourcesLock.upstreams,
): void {
  resolveMesaArchive(archiveDir, upstreams.mesaWink)
  verifyOfflineTintPreflight(archiveDir, target, upstreams)
}

/**
 * GL_VERSION names Mesa's commit. Left alone, Mesa asks git for it, which only works in a checkout, so
 * a build from the source archive would differ from one that fetched the commit.
 */
function verifyMesaVersionNamesPin(libWinkPath: string): void {
  const commit = sourcesLock.upstreams.mesaWink.revision.slice(0, MESA_VERSION_COMMIT_CHARS)
  assert.ok(
    readFileSync(libWinkPath).includes(`(git-${commit})`),
    `Expected Mesa's version in ${libWinkPath} to name the pinned commit ${commit}`,
  )
}

export interface BuildWinkOptions {
  readonly runInstaller?: SysrootInstaller
}

export function buildWink(
  target: WasiTarget = wasiTarget,
  options: BuildWinkOptions = {},
): BuiltWinkArtifact {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    verifyOfflineWinkPreflight(archiveDir, target)
  }
  const tint = buildTint(target, options)
  const { cfg, env } = ensureCppWasiConfig(target, options.runInstaller)
  const outDir = winkOutDirForTarget(target)
  const buildKey = computeWinkBuildKey(target, cfg.sdk, cfg.sysroot, cfg.cFlags, tint)
  const libWinkPath = join(outDir, "libwink.a")
  const includeDir = join(outDir, "include")

  if (
    isStampCurrent(outDir, buildKey) &&
    existsSync(libWinkPath) &&
    existsSync(join(includeDir, "wink.h")) &&
    existsSync(join(includeDir, "wink_waffle.h")) &&
    existsSync(libraryNoticesPath(outDir, WINK_NOTICES_LIBRARY))
  ) {
    return {
      target,
      outDir,
      libWinkPath,
      libWinkTintPath: tint.libWinkTintPath,
      includeDir,
      winkBytes: fileByteSize(libWinkPath),
      tintBytes: tint.bytes,
      tint,
    }
  }

  const { mesonBin, venvBinDir } = ensureMesonVenv()
  const ninjaPath = resolveNinjaPath()
  const toolEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: `${venvBinDir}:${dirname(ninjaPath)}:${env.PATH ?? ""}`,
    NINJA: ninjaPath,
    MESA_GIT_SHA1_OVERRIDE: sourcesLock.upstreams.mesaWink.revision,
  }

  const mesaDir = join(buildRoot, "src/mesa-wink")
  cloneDirectoryTree(ensureMesaSourceCache(), mesaDir)

  const webgpuRoot = stageWebGpuIncludeRoot()
  const crossFile = join(buildRoot, `wasi-${target}.cross.ini`)
  const winkBuildId = computeWinkBuildId()
  writeWasiCrossFile(crossFile, cfg.sdk, cfg.sysroot, target, cfg.cFlags, winkBuildId)

  const isThreaded = target === WASI_THREADS_TARGET
  const mesonBuildDir = join(buildRoot, `meson-wink-${target}`)
  const mesonArgs = [
    "setup",
    mesonBuildDir,
    mesaDir,
    "--cross-file",
    crossFile,
    "-Dbuildtype=release",
    "-Db_ndebug=true",
    "-Db_staticpic=false",
    "-Db_lto=false",
    "-Dplatforms=[]",
    "-Dgallium-drivers=gex_wgpu",
    "-Dvulkan-drivers=[]",
    "-Dglx=disabled",
    "-Degl=disabled",
    "-Dgbm=disabled",
    "-Dglvnd=disabled",
    "-Dopengl=true",
    "-Dgles1=enabled",
    "-Dgles2=enabled",
    "-Dllvm=disabled",
    "-Dgallium-va=disabled",
    "-Dgallium-rusticl=false",
    "-Dteflon=false",
    "-Dvideo-codecs=[]",
    "-Dvalgrind=disabled",
    "-Dlibunwind=disabled",
    "-Dlmsensors=disabled",
    "-Dzstd=disabled",
    "-Dzlib=disabled",
    "-Ddisplay-info=disabled",
    "-Dexpat=disabled",
    "-Dxmlconfig=disabled",
    "-Dspirv-tools=disabled",
    "-Dshader-cache=disabled",
    "-Dbuild-tests=false",
    "-Dtools=[]",
    "-Dperfetto=false",
    "-Dhtml-docs=disabled",
    `-Dgex-emdawn-dir=${webgpuRoot}`,
    `-Dgex-tint-dir=${tint.outDir}`,
    "-Dwink=enabled",
    `-Dgex-wasm-threads=${isThreaded ? "enabled" : "disabled"}`,
  ]
  if (existsSync(join(mesonBuildDir, "build.ninja"))) {
    mesonArgs.splice(1, 0, "--wipe")
  }
  execFileSync(mesonBin, mesonArgs, { env: toolEnv, stdio: "inherit" })

  const jobs = String(Math.max(1, availableParallelism()))
  const ninjaTargets = [WINK_MESA_WHOLE_ARCHIVE].concat(Array.from(WINK_MESA_ARCHIVES))
  execFileSync(ninjaPath, ["-C", mesonBuildDir, "-j", jobs].concat(ninjaTargets), {
    env: toolEnv,
    stdio: "inherit",
  })

  const webgpuSdkIncludeDir = join(packageRoot, "../webgpu-sdk/include")
  const winkWaffleObjs = WINK_WAFFLE_SOURCES.map((relPath) => {
    const obj = join(buildRoot, `${basename(relPath, ".c")}-${target}.o`)
    execFileSync(
      cfg.linker,
      cfg.cFlags.concat(
        `--target=${cfg.target}`,
        `--sysroot=${cfg.sysroot}`,
        "-std=c11",
        "-O2",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-ffunction-sections",
        "-fdata-sections",
        `-DWINK_BUILD_ID="${winkBuildId}"`,
        CHECKOUT_PATH_MAP,
        `-I${join(webgpuRoot, "webgpu/include")}`,
        `-I${join(packageRoot, "include")}`,
        `-I${webgpuSdkIncludeDir}`,
        "-c",
        join(packageRoot, relPath),
        "-o",
        obj,
      ),
      { env: toolEnv, stdio: "inherit" },
    )
    return obj
  })

  // Drop the previous stamp before replacing the archive, even if the build stops midway.
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(includeDir, { recursive: true })
  const llvmAr = join(cfg.sdk, "bin/llvm-ar")
  if (isThreaded) {
    /* wasm-ld -r cannot emit TLS relocations against external libc `errno` under shared memory;
       merge the Mesa static archives + the Waffle backend objects via an llvm-ar MRI script. */
    const mriArchives = [WINK_MESA_WHOLE_ARCHIVE].concat(Array.from(WINK_MESA_ARCHIVES))
    const mriLines = [`create ${libWinkPath}`].concat(
      mriArchives.map((relPath) => `addlib ${join(mesonBuildDir, relPath)}`),
      winkWaffleObjs.map((obj) => `addmod ${obj}`),
      ["save", "end", ""],
    )
    execFileSync(llvmAr, ["-M"], {
      env: toolEnv,
      input: mriLines.join("\n"),
      stdio: ["pipe", "inherit", "inherit"],
    })
  } else {
    const winkRelocObj = join(mesonBuildDir, "src/gallium/targets/wink-wasm/wink.o")
    const wasmLd = join(cfg.sdk, "bin/wasm-ld")
    const relocArgs = [
      "-r",
      "-o",
      winkRelocObj,
      "--whole-archive",
      join(mesonBuildDir, WINK_MESA_WHOLE_ARCHIVE),
      "--no-whole-archive",
    ].concat(WINK_MESA_ARCHIVES.map((relPath) => join(mesonBuildDir, relPath)))
    execFileSync(wasmLd, relocArgs, { env: toolEnv, stdio: "inherit" })
    assert.ok(existsSync(winkRelocObj), `Missing wink.o at ${winkRelocObj}`)
    execFileSync(llvmAr, ["rcs", libWinkPath, winkRelocObj].concat(winkWaffleObjs), {
      env: toolEnv,
      stdio: "inherit",
    })
  }

  verifyMesaVersionNamesPin(libWinkPath)
  if (target === wasiTarget) {
    verifySingleThreadedArchiveHygiene(cfg.sdk, libWinkPath, "libwink.a")
  } else {
    verifyArchiveNoEmscriptenSymbols(cfg.sdk, libWinkPath, `libwink.a (${target})`)
  }

  copyFileSync(join(mesaDir, "src/gallium/targets/wink-wasm/wink.h"), join(includeDir, "wink.h"))
  copyFileSync(join(packageRoot, "include/wink_waffle.h"), join(includeDir, "wink_waffle.h"))
  installWinkNotices(ninjaPath, mesonBuildDir, mesaDir, outDir)
  writeStamp(outDir, buildKey)

  return {
    target,
    outDir,
    libWinkPath,
    libWinkTintPath: tint.libWinkTintPath,
    includeDir,
    winkBytes: fileByteSize(libWinkPath),
    tintBytes: tint.bytes,
    tint,
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  if (process.argv.includes("--provision-meson-venv")) {
    const { mesonBin, venvBinDir } = ensureMesonVenv()
    console.log(JSON.stringify({ status: "ok", mesonBin, venvBinDir }, null, 2))
  } else {
    const targets = process.argv.includes("--all") ? ALL_WINK_TARGETS : [wasiTarget]
    const results = targets.map((target) => buildWink(target))
    console.log(
      JSON.stringify(
        {
          status: "ok",
          results: results.map((result) => ({
            target: result.target,
            libWinkPath: result.libWinkPath,
            winkBytes: result.winkBytes,
            libWinkTintPath: result.libWinkTintPath,
            tintBytes: result.tintBytes,
          })),
        },
        null,
        2,
      ),
    )
  }
}
