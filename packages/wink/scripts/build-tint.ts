import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs"
import { availableParallelism } from "node:os"
import { dirname, join, relative } from "node:path"
import { pathToFileURL } from "node:url"
import { WASI_THREADS_TARGET, wasiTarget, type WasiTarget } from "@waffle-os/runtime/tooling"
import { CHECKOUT_PATH_MAP } from "../../../tools/offline/build-paths.ts"
import {
  builtLibraryNotices,
  installLibraryNotices,
  libraryNoticesPath,
  noticeToolDigest,
  type LibraryUpstream,
} from "../../../tools/notices/installed-notices.ts"
import { ninjaBuildSources } from "../../../tools/notices/ninja-sources.ts"
import {
  ALL_WINK_TARGETS,
  applyPatchFile,
  buildRoot,
  cloneDirectoryTree,
  copyMatchingTree,
  ensureAtomicPinnedSourceCache,
  ensureCppWasiConfig,
  extractTarballIntoDir,
  fileByteSize,
  findFilesByPattern,
  isStampCurrent,
  packageRoot,
  resolveNinjaPath,
  resolveOfflineArchive,
  resolveOfflineSysrootEnv,
  resolveSourceCacheDir,
  sha256File,
  sha256String,
  sourcesLock,
  tintOutDirForTarget,
  toolchainFile,
  verifyArchiveNoEmscriptenSymbols,
  verifySingleThreadedArchiveHygiene,
  WASI_THREADS_COMPILE_FLAGS,
  wasiLibcPinFile,
  writeStamp,
  type SourcePinEntry,
  type SysrootInstaller,
} from "./common.ts"

const TINT_SOURCE_CACHE_PREFIX = "dawn"
export const TINT_NOTICES_LIBRARY = "wink-tint"

/** Where the other upstreams sit in the Dawn tree. */
const TINT_SOURCE_DIRS = {
  abseilCpp: "third_party/abseil-cpp",
  spirvTools: "third_party/spirv-tools/src",
  spirvHeaders: "third_party/spirv-headers/src",
} as const

/** Tint's API headers and all they include. They use neither Abseil nor the rest of Dawn. */
const TINT_HEADER_TREES = ["src/tint", "src/utils"] as const
const TINT_HEADER_EXTENSIONS = [".h", ".inc"] as const
const TINT_WARN_SUPPRESSIONS = "-Wno-c2y-extensions -Wno-deprecated-pragma"

export interface TintUpstreamEntry {
  readonly repository: string
  readonly revision: string
  readonly archive?: string
  readonly archiveSha256?: string
}

export interface TintUpstreamPins {
  readonly dawn: TintUpstreamEntry
  readonly abseilCpp: TintUpstreamEntry
  readonly spirvTools: TintUpstreamEntry
  readonly spirvHeaders: TintUpstreamEntry
  readonly [key: string]: TintUpstreamEntry
}

export interface EnsureDawnSourceCacheOptions {
  readonly cacheDir?: string
  readonly upstreams?: TintUpstreamPins
  readonly populate?: (stageDir: string, upstreams: TintUpstreamPins) => void
}

export interface BuiltTintArtifact {
  readonly target: WasiTarget
  readonly outDir: string
  readonly libTintPath: string
  readonly libWinkTintPath: string
  readonly includeDir: string
  readonly bytes: number
  readonly mergedArchives: number
}

function fetchGitAt(dir: string, repoUrl: string, revision: string): void {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  execFileSync("git", ["-C", dir, "init", "-q"], { stdio: "inherit" })
  execFileSync("git", ["-C", dir, "fetch", "-q", "--depth", "1", repoUrl, revision], {
    stdio: "inherit",
  })
  execFileSync("git", ["-C", dir, "checkout", "-q", "FETCH_HEAD"], { stdio: "inherit" })
}

export function getTintSourcePins(
  upstreams: TintUpstreamPins = sourcesLock.upstreams,
): readonly SourcePinEntry[] {
  const pins: SourcePinEntry[] = []
  for (const [name, entry] of Object.entries(upstreams)) {
    if (name === "mesaWink") continue
    pins.push({ name, repository: entry.repository, revision: entry.revision })
  }
  return pins
}

interface VerifiedTintOfflineArchives {
  readonly dawnArchive: string
  readonly abseilArchive: string
  readonly spvToolsArchive: string
  readonly spvHeadersArchive: string
}

export function verifyTintOfflineArchives(
  archiveDir: string,
  upstreams: TintUpstreamPins = sourcesLock.upstreams,
): VerifiedTintOfflineArchives {
  return {
    dawnArchive: resolveOfflineArchive(archiveDir, "dawn", upstreams.dawn.archiveSha256),
    abseilArchive: resolveOfflineArchive(
      archiveDir,
      "abseil-cpp",
      upstreams.abseilCpp.archiveSha256,
    ),
    spvToolsArchive: resolveOfflineArchive(
      archiveDir,
      "spirv-tools",
      upstreams.spirvTools.archiveSha256,
    ),
    spvHeadersArchive: resolveOfflineArchive(
      archiveDir,
      "spirv-headers",
      upstreams.spirvHeaders.archiveSha256,
    ),
  }
}

function populateDawnSourceDir(stageDir: string, upstreams: TintUpstreamPins): void {
  const dawnPin = upstreams.dawn
  const abseilPin = upstreams.abseilCpp
  const spvToolsPin = upstreams.spirvTools
  const spvHeadersPin = upstreams.spirvHeaders
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    const verified = verifyTintOfflineArchives(archiveDir, upstreams)
    extractTarballIntoDir(verified.dawnArchive, stageDir)
    extractTarballIntoDir(verified.abseilArchive, join(stageDir, "third_party/abseil-cpp"))
    extractTarballIntoDir(verified.spvToolsArchive, join(stageDir, "third_party/spirv-tools/src"))
    extractTarballIntoDir(
      verified.spvHeadersArchive,
      join(stageDir, "third_party/spirv-headers/src"),
    )
    return
  }

  fetchGitAt(stageDir, dawnPin.repository, dawnPin.revision)
  fetchGitAt(join(stageDir, "third_party/abseil-cpp"), abseilPin.repository, abseilPin.revision)
  fetchGitAt(
    join(stageDir, "third_party/spirv-tools/src"),
    spvToolsPin.repository,
    spvToolsPin.revision,
  )
  fetchGitAt(
    join(stageDir, "third_party/spirv-headers/src"),
    spvHeadersPin.repository,
    spvHeadersPin.revision,
  )
}

export function ensureDawnSourceCache(options: EnsureDawnSourceCacheOptions = {}): string {
  const upstreams = options.upstreams ?? sourcesLock.upstreams
  const cacheDir = options.cacheDir ?? resolveSourceCacheDir()
  const populate = options.populate ?? populateDawnSourceDir
  return ensureAtomicPinnedSourceCache({
    cacheDir,
    prefix: TINT_SOURCE_CACHE_PREFIX,
    pins: getTintSourcePins(upstreams),
    populate: (stageDir) => populate(stageDir, upstreams),
  })
}

function computeTintBuildKey(target: WasiTarget, sdkPath: string, sysrootPath: string): string {
  const patchHashes = sourcesLock.upstreams.dawn.patches.map((relPath) =>
    sha256File(join(packageRoot, relPath)),
  )
  return sha256String(
    JSON.stringify({
      target,
      sourcePins: getTintSourcePins(sourcesLock.upstreams),
      patches: patchHashes,
      licenses: tintUpstreams().map((upstream) => ({
        license: upstream.license,
        licenseTexts: upstream.licenseTexts,
        excludedLicenses: upstream.excludedLicenses,
        portedLicenses: upstream.portedLicenses,
      })),
      script: sha256File(import.meta.filename),
      noticeTool: noticeToolDigest(),
      headerTrees: TINT_HEADER_TREES,
      sdkPath,
      sysrootPath,
      toolchainHash: sha256File(toolchainFile),
      wasiLibcPinHash: sha256File(wasiLibcPinFile),
      flags: TINT_WARN_SUPPRESSIONS,
      pathMap: CHECKOUT_PATH_MAP,
    }),
  )
}

function tintUpstreams(): readonly LibraryUpstream[] {
  const { dawn, abseilCpp, spirvTools, spirvHeaders } = sourcesLock.upstreams
  return [
    { name: "dawn", ...dawn },
    { name: "abseil-cpp", directory: TINT_SOURCE_DIRS.abseilCpp, ...abseilCpp },
    { name: "spirv-tools", directory: TINT_SOURCE_DIRS.spirvTools, ...spirvTools },
    { name: "spirv-headers", directory: TINT_SOURCE_DIRS.spirvHeaders, ...spirvHeaders },
  ]
}

/** Each upstream's license and the notice comments of the archives' sources and the headers. */
function installTintNotices(
  ninja: string,
  buildDir: string,
  sourceDir: string,
  archives: readonly string[],
  outDir: string,
): void {
  const outputs = archives.map((archive) => relative(buildDir, archive))
  installLibraryNotices(
    outDir,
    TINT_NOTICES_LIBRARY,
    builtLibraryNotices({
      name: "dawn",
      packageRoot,
      upstreams: tintUpstreams(),
      sourceDir,
      buildDir,
      includeDir: join(outDir, "include"),
      ...ninjaBuildSources({ ninja, buildDir, sourceDir, outputs }),
    }),
  )
}

function mergeArchivesWithMri(
  llvmAr: string,
  archives: readonly string[],
  outArchive: string,
): void {
  assert.ok(archives.length > 0, "No Tint/Abseil/SPIRV-Tools static archives found to merge")
  mkdirSync(dirname(outArchive), { recursive: true })
  rmSync(outArchive, { force: true })
  const lines = [`create ${outArchive}`].concat(
    archives.map((archivePath) => `addlib ${archivePath}`),
    ["save", "end", ""],
  )
  execFileSync(llvmAr, ["-M"], { input: lines.join("\n"), stdio: ["pipe", "inherit", "inherit"] })
  execFileSync(llvmAr, ["t", outArchive], { stdio: "ignore" })
}

export function verifyOfflineTintPreflight(
  archiveDir: string,
  target: WasiTarget,
  upstreams?: TintUpstreamPins,
): void {
  verifyTintOfflineArchives(archiveDir, upstreams)
  resolveOfflineSysrootEnv({ target, cpp: true })
}

export interface BuildTintOptions {
  readonly runInstaller?: SysrootInstaller
}

export function buildTint(
  target: WasiTarget = wasiTarget,
  options: BuildTintOptions = {},
): BuiltTintArtifact {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    verifyOfflineTintPreflight(archiveDir, target)
  }
  const { cfg, env } = ensureCppWasiConfig(target, options.runInstaller)
  const ninjaPath = resolveNinjaPath()
  const outDir = tintOutDirForTarget(target)
  const buildKey = computeTintBuildKey(target, cfg.sdk, cfg.sysroot)
  const libTintPath = join(outDir, "libtint.a")
  const libWinkTintPath = join(outDir, "libwink_tint.a")
  const includeDir = join(outDir, "include")

  if (
    isStampCurrent(outDir, buildKey) &&
    existsSync(libTintPath) &&
    existsSync(libWinkTintPath) &&
    existsSync(join(includeDir, "src/tint")) &&
    existsSync(libraryNoticesPath(outDir, TINT_NOTICES_LIBRARY))
  ) {
    return {
      target,
      outDir,
      libTintPath,
      libWinkTintPath,
      includeDir,
      bytes: fileByteSize(libWinkTintPath),
      mergedArchives: 0,
    }
  }

  const cachedDawn = ensureDawnSourceCache()
  const patchedDawnDir = join(buildRoot, "src/dawn")
  cloneDirectoryTree(cachedDawn, patchedDawnDir)
  for (const relPatch of sourcesLock.upstreams.dawn.patches) {
    applyPatchFile(patchedDawnDir, join(packageRoot, relPatch))
  }

  const cmakeBuildDir = join(buildRoot, `cmake-tint-${target}`)
  const stageDir = join(buildRoot, `tint-${target}.staging`)
  rmSync(cmakeBuildDir, { recursive: true, force: true })
  rmSync(stageDir, { recursive: true, force: true })
  mkdirSync(cmakeBuildDir, { recursive: true })

  const threadFlags =
    target === WASI_THREADS_TARGET ? `${WASI_THREADS_COMPILE_FLAGS.join(" ")} ` : ""
  const cFlags = `${threadFlags}${TINT_WARN_SUPPRESSIONS} -D_WASI_EMULATED_PROCESS_CLOCKS ${CHECKOUT_PATH_MAP}`
  const cxxFlags = `${threadFlags}-fno-rtti ${TINT_WARN_SUPPRESSIONS} -D_WASI_EMULATED_PROCESS_CLOCKS ${CHECKOUT_PATH_MAP}`
  const jobs = String(Math.max(1, availableParallelism()))

  let mergedArchives = 0
  try {
    execFileSync(
      "cmake",
      [
        "-S",
        patchedDawnDir,
        "-B",
        cmakeBuildDir,
        "-G",
        "Ninja",
        `-DCMAKE_MAKE_PROGRAM=${ninjaPath}`,
        `-DCMAKE_TOOLCHAIN_FILE=${toolchainFile}`,
        `-DWAFFLE_SDK_PATH=${cfg.sdk}`,
        `-DWAFFLE_SYSROOT=${cfg.sysroot}`,
        `-DWAFFLE_TARGET=${cfg.target}`,
        "-DWAFFLE_EXCEPTIONS=OFF",
        "-DCMAKE_BUILD_TYPE=Release",
        `-DCMAKE_C_FLAGS=${cFlags}`,
        `-DCMAKE_CXX_FLAGS=${cxxFlags}`,
        "-DTINT_BUILD_AS_OTHER_OS=ON",
        "-DDAWN_ENABLE_VULKAN=OFF",
        "-DDAWN_ENABLE_D3D11=OFF",
        "-DDAWN_ENABLE_D3D12=OFF",
        "-DDAWN_ENABLE_METAL=OFF",
        "-DDAWN_ENABLE_OPENGLES=OFF",
        "-DDAWN_ENABLE_DESKTOP_GL=OFF",
        "-DDAWN_ENABLE_NULL=OFF",
        "-DDAWN_ENABLE_SWIFTSHADER=OFF",
        "-DDAWN_BUILD_SAMPLES=OFF",
        "-DDAWN_BUILD_TESTS=OFF",
        "-DDAWN_BUILD_BENCHMARKS=OFF",
        "-DDAWN_BUILD_PROTOBUF=OFF",
        "-DTINT_BUILD_TESTS=OFF",
        "-DTINT_BUILD_CMD_TOOLS=OFF",
        "-DTINT_BUILD_IR_BINARY=OFF",
        "-DTINT_BUILD_SPV_READER=ON",
        "-DTINT_BUILD_WGSL_WRITER=ON",
        "-DTINT_BUILD_WGSL_READER=ON",
        "-DTINT_BUILD_GLSL_WRITER=OFF",
        "-DTINT_BUILD_GLSL_VALIDATOR=OFF",
        "-DTINT_BUILD_MSL_WRITER=OFF",
        "-DTINT_BUILD_HLSL_WRITER=OFF",
        "-DTINT_BUILD_SPV_WRITER=OFF",
        "-DDAWN_USE_GLFW=OFF",
        "-DDAWN_USE_X11=OFF",
        "-DDAWN_USE_WAYLAND=OFF",
        "-DDAWN_ENABLE_INSTALL=OFF",
        "-DTINT_ENABLE_INSTALL=OFF",
      ],
      { env, stdio: "inherit" },
    )

    execFileSync("cmake", ["--build", cmakeBuildDir, "--target", "tint_api", "-j", jobs], {
      env,
      stdio: "inherit",
    })

    const archives = findFilesByPattern(join(cmakeBuildDir, "src/tint"), /^libtint_.*\.a$/).concat(
      findFilesByPattern(cmakeBuildDir, /^libabsl_.*\.a$/),
      findFilesByPattern(join(cmakeBuildDir, "third_party/spirv-tools"), /^libSPIRV-Tools.*\.a$/),
    )
    mergedArchives = archives.length

    mkdirSync(stageDir, { recursive: true })
    const llvmAr = join(cfg.sdk, "bin/llvm-ar")
    const stagedWinkTint = join(stageDir, "libwink_tint.a")
    mergeArchivesWithMri(llvmAr, archives, stagedWinkTint)
    if (target === wasiTarget) {
      verifySingleThreadedArchiveHygiene(cfg.sdk, stagedWinkTint, "libwink_tint.a")
    } else {
      verifyArchiveNoEmscriptenSymbols(cfg.sdk, stagedWinkTint, `libwink_tint.a (${target})`)
    }
    /* Mesa's src/wink/compiler/meson.build searches for libtint.a via cpp.find_library('tint'). */
    execFileSync("cp", ["--reflink=auto", stagedWinkTint, join(stageDir, "libtint.a")])

    const stagedInclude = join(stageDir, "include")
    for (const tree of TINT_HEADER_TREES) {
      const headers = copyMatchingTree(patchedDawnDir, tree, stagedInclude, TINT_HEADER_EXTENSIONS)
      assert.ok(headers > 0, `Failed to stage the headers in ${tree}`)
    }

    installTintNotices(ninjaPath, cmakeBuildDir, patchedDawnDir, archives, stageDir)

    rmSync(outDir, { recursive: true, force: true })
    mkdirSync(dirname(outDir), { recursive: true })
    execFileSync("mv", [stageDir, outDir])
    writeStamp(outDir, buildKey)
  } finally {
    rmSync(cmakeBuildDir, { recursive: true, force: true })
    rmSync(stageDir, { recursive: true, force: true })
  }

  return {
    target,
    outDir,
    libTintPath,
    libWinkTintPath,
    includeDir,
    bytes: fileByteSize(libWinkTintPath),
    mergedArchives,
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const targets = process.argv.includes("--all") ? ALL_WINK_TARGETS : [wasiTarget]
  const results = targets.map((target) => buildTint(target))
  console.log(JSON.stringify({ status: "ok", results }, null, 2))
}
