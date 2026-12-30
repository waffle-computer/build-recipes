import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, realpathSync, rmSync } from "node:fs"
import { availableParallelism } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { WASI_THREADS_TARGET, wasiTarget, type WasiTarget } from "@waffle-os/runtime/tooling"
import {
  builtLibraryNotices,
  installLibraryNotices,
  libraryNoticesPath,
  licenseFileSection,
  noticeToolDigest,
} from "../../../tools/notices/installed-notices.ts"
import { ninjaBuildSources } from "../../../tools/notices/ninja-sources.ts"
import {
  stageWebGpuSdkHeaders,
  type StagedWebGpuSdkHeaders,
} from "../../webgpu-sdk/scripts/build-sdk.ts"
import {
  buildWaylandSdk,
  verifyOfflineWaylandSdkPreflight,
  type PreparedWaylandSdk,
  type WaylandSdkTargetLibs,
} from "../../webgpu-sdk/scripts/build-wayland-sdk.ts"
import {
  buildWink,
  verifyOfflineWinkPreflight,
  type WinkPreflightPins,
} from "../../wink/scripts/build-wink.ts"
import {
  ensureAtomicPinnedSourceCache,
  extractTarballIntoDir,
  resolveOfflineArchive,
  verifyArchiveNoEmscriptenSymbols,
  verifySingleThreadedArchiveHygiene,
  type SourcePinEntry,
} from "../../wink/scripts/common.ts"
import {
  ALL_SDL3_TARGETS,
  applyPatchFile,
  buildRoot,
  cloneDirectoryTree,
  ensureWasiConfig,
  fileByteSize,
  isStampCurrent,
  packageRoot,
  resolveNinjaPath,
  resolveOfflineSysrootEnv,
  resolveSourceCacheDir,
  sdlOutDir,
  sha256File,
  sha256String,
  sourcesLock,
  toolchainFile,
  wasiLibcPinFile,
  writeStamp,
  type SysrootInstaller,
} from "./common.ts"

const SDL_SOURCE_CACHE_PREFIX = "sdl3"
export const SDL3_NOTICES_LIBRARY = "sdl3-wink"
const PACKAGE_LICENSE_FILES = ["LICENSE"].concat(sourcesLock.upstreams.sdl3.packageLicenseTexts)
const LOCAL_SDL_REF = "/work/projects/references/SDL"
const GIT_ARCHIVE_MAX_BUFFER_BYTES = 512 * 1024 * 1024
const NM_MAX_BUFFER_BYTES = 64 * 1024 * 1024
const FORBIDDEN_SDL_LOADER_UNDEFS =
  /\b(?:dlopen|dlsym|dlclose|wl_egl_window_\w+|egl[A-Z]\w*|glX[A-Z]\w*|vkGetInstanceProcAddr|vkCreateInstance)\b/

export interface SdlUpstreamPin {
  readonly repository: string
  readonly revision: string
  readonly archive?: string
  readonly archiveSha256?: string
}

export interface EnsureSdlSourceCacheOptions {
  readonly cacheDir?: string
  readonly pin?: SdlUpstreamPin
  readonly populate?: (stageDir: string, pin: SdlUpstreamPin) => void
}

export interface BuiltSdl3Target {
  readonly target: WasiTarget
  readonly prefixDir: string
  readonly libSdl3Path: string
  readonly includeDir: string
  readonly bytes: number
}

export interface BuiltSdl3Artifacts {
  readonly wayland: PreparedWaylandSdk
  readonly targets: Readonly<Partial<Record<WasiTarget, BuiltSdl3Target>>>
}

export function getSdlSourcePins(
  pin: SdlUpstreamPin = sourcesLock.upstreams.sdl3,
): readonly SourcePinEntry[] {
  return [{ name: "sdl3", repository: pin.repository, revision: pin.revision }]
}

function populateSdlSourceDir(sdlDir: string, pin: SdlUpstreamPin): void {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    const archivePath = resolveOfflineArchive(archiveDir, "sdl3", pin.archiveSha256)
    extractTarballIntoDir(archivePath, sdlDir)
    return
  }

  const hasLocalRef =
    existsSync(join(LOCAL_SDL_REF, ".git")) &&
    spawnSync("git", ["-C", LOCAL_SDL_REF, "cat-file", "-e", `${pin.revision}^{commit}`], {
      stdio: "ignore",
    }).status === 0

  if (hasLocalRef) {
    /* Read-only export from local reference clone; never modifies /work/projects/references/. */
    const tar = execFileSync(
      "git",
      ["-C", LOCAL_SDL_REF, "archive", "--format=tar", pin.revision],
      {
        maxBuffer: GIT_ARCHIVE_MAX_BUFFER_BYTES,
      },
    )
    execFileSync("tar", ["-xf", "-", "-C", sdlDir], {
      input: tar,
      stdio: ["pipe", "inherit", "inherit"],
    })
    return
  }

  execFileSync("git", ["-C", sdlDir, "init", "-q"], { stdio: "inherit" })
  execFileSync("git", ["-C", sdlDir, "fetch", "-q", "--depth", "1", pin.repository, pin.revision], {
    stdio: "inherit",
  })
  execFileSync("git", ["-C", sdlDir, "checkout", "-q", "FETCH_HEAD"], { stdio: "inherit" })
}

export function ensureSdlSourceCache(options: EnsureSdlSourceCacheOptions = {}): string {
  const pin = options.pin ?? sourcesLock.upstreams.sdl3
  const cacheDir = options.cacheDir ?? resolveSourceCacheDir()
  const populate =
    options.populate ??
    ((stageDir: string, targetPin: SdlUpstreamPin) => populateSdlSourceDir(stageDir, targetPin))
  return ensureAtomicPinnedSourceCache({
    cacheDir,
    prefix: SDL_SOURCE_CACHE_PREFIX,
    pins: getSdlSourcePins(pin),
    populate: (stageDir) => populate(stageDir, pin),
  })
}

function stagePatchedSdlTree(): string {
  const cachedSdl = ensureSdlSourceCache()
  const patchedDir = join(buildRoot, "src/sdl3")
  cloneDirectoryTree(cachedSdl, patchedDir)
  for (const relPatch of sourcesLock.upstreams.sdl3.patches) {
    applyPatchFile(patchedDir, join(packageRoot, relPatch))
  }
  for (const relSource of sourcesLock.upstreams.sdl3.stagedSources) {
    const fileName = relSource.split("/").pop()!
    copyFileSync(join(packageRoot, relSource), join(patchedDir, "src/video/wayland", fileName))
  }
  return patchedDir
}

function computeSdlBuildKey(
  target: WasiTarget,
  sdkPath: string,
  sysrootPath: string,
  winkIncludeDir: string,
  webgpuHeaders: StagedWebGpuSdkHeaders,
  targetWayland: WaylandSdkTargetLibs,
): string {
  const patchHashes = sourcesLock.upstreams.sdl3.patches.map((relPath) =>
    sha256File(join(packageRoot, relPath)),
  )
  const stagedHashes = sourcesLock.upstreams.sdl3.stagedSources.map((relPath) =>
    sha256File(join(packageRoot, relPath)),
  )
  const webgpuHeaderHashes = webgpuHeaders.inputFiles.map((filePath) => sha256File(filePath))
  return sha256String(
    JSON.stringify({
      sdl3: getSdlSourcePins(sourcesLock.upstreams.sdl3),
      target,
      patches: patchHashes,
      staged: stagedHashes,
      license: sourcesLock.upstreams.sdl3.license,
      licenseTexts: sourcesLock.upstreams.sdl3.licenseTexts,
      portedLicenses: sourcesLock.upstreams.sdl3.portedLicenses,
      excludedLicenses: sourcesLock.upstreams.sdl3.excludedLicenses,
      packageLicenses: PACKAGE_LICENSE_FILES.map((path) => sha256File(join(packageRoot, path))),
      script: sha256File(import.meta.filename),
      noticeTool: noticeToolDigest(),
      sdkPath,
      sysrootPath,
      wasiLibcPinHash: sha256File(wasiLibcPinFile),
      toolchainHash: sha256File(toolchainFile),
      winkHeader: sha256File(join(winkIncludeDir, "wink.h")),
      winkWaffleHeader: sha256File(join(winkIncludeDir, "wink_waffle.h")),
      webgpuHeaders: webgpuHeaderHashes,
      waylandInputKey: targetWayland.inputKey,
    }),
  )
}

export function verifySdlArchiveHygiene(
  sdkPath: string,
  archivePath: string,
  target: WasiTarget,
): void {
  const label = `libSDL3.a (${target})`
  if (target === wasiTarget) {
    verifySingleThreadedArchiveHygiene(sdkPath, archivePath, label)
  } else {
    verifyArchiveNoEmscriptenSymbols(sdkPath, archivePath, label)
  }

  const llvmNm = join(sdkPath, "bin/llvm-nm")
  const undefs = execFileSync(llvmNm, ["-u", archivePath], {
    encoding: "utf8",
    maxBuffer: NM_MAX_BUFFER_BYTES,
  })
  const forbidden = undefs.match(FORBIDDEN_SDL_LOADER_UNDEFS)
  assert.equal(
    forbidden,
    null,
    `${label} must not reference dynamic loader, EGL, GLX, or Vulkan loader symbols, found: ${forbidden?.[0]}`,
  )
}

/** SDL's license texts and the notice comments of libSDL3.a's sources and installed headers. */
function installSdlNotices(
  ninja: string,
  buildDir: string,
  sourceDir: string,
  prefixDir: string,
): void {
  installLibraryNotices(
    prefixDir,
    SDL3_NOTICES_LIBRARY,
    PACKAGE_LICENSE_FILES.map((path) =>
      licenseFileSection("@waffle-os/sdl3-wink", join(packageRoot, path)),
    ).concat(
      builtLibraryNotices({
        name: "sdl3",
        packageRoot,
        upstreams: [{ name: "sdl3", ...sourcesLock.upstreams.sdl3 }],
        sourceDir,
        buildDir,
        includeDir: join(prefixDir, "include"),
        ...ninjaBuildSources({ ninja, buildDir, sourceDir, outputs: ["libSDL3.a"] }),
      }),
    ),
  )
}

function buildSdl3Target(
  target: WasiTarget,
  getPatchedSdlDir: () => string,
  wayland: PreparedWaylandSdk,
  winkIncludeDir: string,
  webgpuHeaders: StagedWebGpuSdkHeaders,
): BuiltSdl3Target {
  const { cfg, env } = ensureWasiConfig(target, true)
  const targetWayland = wayland.targets[target]
  assert.ok(targetWayland, `Missing Wayland SDK archives for target ${target}`)

  const prefixDir = join(sdlOutDir, target)
  const libSdl3Path = join(prefixDir, "lib/libSDL3.a")
  const includeDir = join(prefixDir, "include")
  const buildKey = computeSdlBuildKey(
    target,
    cfg.sdk,
    cfg.sysroot,
    winkIncludeDir,
    webgpuHeaders,
    targetWayland,
  )

  if (
    isStampCurrent(prefixDir, buildKey) &&
    existsSync(libSdl3Path) &&
    existsSync(join(includeDir, "SDL3/SDL.h")) &&
    existsSync(libraryNoticesPath(prefixDir, SDL3_NOTICES_LIBRARY))
  ) {
    return {
      target,
      prefixDir,
      libSdl3Path,
      includeDir,
      bytes: fileByteSize(libSdl3Path),
    }
  }

  const patchedSdlDir = getPatchedSdlDir()
  const ninjaPath = resolveNinjaPath()
  const cmakeBuildDir = join(buildRoot, `cmake-sdl3-${target}`)
  const isThreaded = target === WASI_THREADS_TARGET

  const cFlags = [
    "-O2",
    "-ffunction-sections",
    "-fdata-sections",
    "-Wno-documentation",
    "-Wno-documentation-deprecated-sync",
    "-D_GNU_SOURCE",
    "-D_POSIX_C_SOURCE=200809L",
    "-D_WASI_EMULATED_MMAN",
    "-D_WASI_EMULATED_SIGNAL",
    "-D_WASI_EMULATED_PROCESS_CLOCKS",
    "-D_WASI_EMULATED_GETPID",
    `-I${winkIncludeDir}`,
    `-I${webgpuHeaders.publicIncludeDir}`,
    `-I${webgpuHeaders.stagedIncludeDir}`,
    `-I${wayland.includeDir}`,
  ].join(" ")

  const toolEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: `${dirname(ninjaPath)}:${env.PATH ?? ""}`,
    PKG_CONFIG_LIBDIR: targetWayland.pkgConfigDir,
    PKG_CONFIG_PATH: targetWayland.pkgConfigDir,
    PKG_CONFIG_SYSROOT_DIR: "",
  }

  rmSync(cmakeBuildDir, { recursive: true, force: true })
  rmSync(prefixDir, { recursive: true, force: true })

  const cmakeArgs = [
    "-S",
    patchedSdlDir,
    "-B",
    cmakeBuildDir,
    "-G",
    "Ninja",
    `-DCMAKE_MAKE_PROGRAM=${ninjaPath}`,
    `-DCMAKE_TOOLCHAIN_FILE=${toolchainFile}`,
    `-DWAFFLE_SDK_PATH=${cfg.sdk}`,
    `-DWAFFLE_SYSROOT=${cfg.sysroot}`,
    `-DWAFFLE_TARGET=${target}`,
    "-DWAFFLE_EXCEPTIONS=OFF",
    "-DWAFFLE_SOCKETS=ON",
    "-DCMAKE_BUILD_TYPE=Release",
    `-DCMAKE_INSTALL_PREFIX=${prefixDir}`,
    `-DCMAKE_C_FLAGS=${cFlags}`,
    `-DWAYLAND_SCANNER=${wayland.waylandScanner}`,
    "-DSDL_SHARED=OFF",
    "-DSDL_STATIC=ON",
    "-DSDL_TEST_LIBRARY=OFF",
    "-DSDL_TESTS=OFF",
    "-DSDL_EXAMPLES=OFF",
    "-DSDL_INSTALL=ON",
    "-DSDL_DISABLE_INSTALL_DOCS=ON",
    "-DSDL_WAYLAND=ON",
    "-DSDL_WAYLAND_SHARED=OFF",
    "-DSDL_WAYLAND_LIBDECOR=OFF",
    "-DSDL_OPENGL=ON",
    "-DSDL_OPENGLES=ON",
    "-DSDL_VULKAN=OFF",
    "-DSDL_GPU=OFF",
    "-DSDL_X11=OFF",
    "-DSDL_KMSDRM=OFF",
    "-DSDL_OFFSCREEN=OFF",
    "-DSDL_DUMMYVIDEO=OFF",
    "-DSDL_AUDIO=OFF",
    "-DSDL_RENDER=OFF",
    "-DSDL_JOYSTICK=OFF",
    "-DSDL_HAPTIC=OFF",
    "-DSDL_HIDAPI=OFF",
    "-DSDL_POWER=OFF",
    "-DSDL_SENSOR=OFF",
    "-DSDL_CAMERA=OFF",
    "-DSDL_DIALOG=OFF",
    "-DSDL_TRAY=OFF",
    "-DSDL_DBUS=OFF",
    "-DSDL_IBUS=OFF",
    "-DSDL_LIBUDEV=OFF",
    "-DSDL_ALSA=OFF",
    "-DSDL_PIPEWIRE=OFF",
    "-DSDL_PULSEAUDIO=OFF",
    "-DSDL_JACK=OFF",
    "-DSDL_SNDIO=OFF",
    "-DSDL_OSS=OFF",
    "-DSDL_LIBICONV=OFF",
    "-DSDL_ASSEMBLY=OFF",
    `-DSDL_PTHREADS=${isThreaded ? "ON" : "OFF"}`,
    `-DSDL_PTHREADS_SEM=${isThreaded ? "ON" : "OFF"}`,
    "-DSDL_CLOCK_GETTIME=ON",
    `-DSDL_REVISION=SDL-waffle-${sourcesLock.upstreams.sdl3.revision.slice(0, 8)}`,
  ]

  execFileSync("cmake", cmakeArgs, { env: toolEnv, stdio: "inherit" })

  const jobs = String(Math.max(1, availableParallelism()))
  execFileSync(ninjaPath, ["-C", cmakeBuildDir, "-j", jobs, "SDL3-static"], {
    env: toolEnv,
    stdio: "inherit",
  })
  execFileSync("cmake", ["--install", cmakeBuildDir], { env: toolEnv, stdio: "inherit" })

  assert.ok(existsSync(libSdl3Path), `Expected installed libSDL3.a at ${libSdl3Path}`)
  verifySdlArchiveHygiene(cfg.sdk, libSdl3Path, target)
  installSdlNotices(ninjaPath, cmakeBuildDir, patchedSdlDir, prefixDir)
  writeStamp(prefixDir, buildKey)

  return {
    target,
    prefixDir,
    libSdl3Path,
    includeDir,
    bytes: fileByteSize(libSdl3Path),
  }
}

interface SdlPreflightPins {
  readonly sdl3: SdlUpstreamPin
  readonly wink: WinkPreflightPins
}

function verifyOfflineSdl3Preflight(
  archiveDir: string,
  targets: readonly WasiTarget[],
  pins?: SdlPreflightPins,
): void {
  const primaryTarget = targets[0] ?? wasiTarget
  const sdl = pins?.sdl3 ?? sourcesLock.upstreams.sdl3
  resolveOfflineArchive(archiveDir, "sdl3", sdl.archiveSha256)
  verifyOfflineWinkPreflight(archiveDir, primaryTarget, pins?.wink)
  verifyOfflineWaylandSdkPreflight(archiveDir, targets)
  for (const target of targets) {
    resolveOfflineSysrootEnv({ target, cpp: true })
  }
}

export interface BuildSdl3Options {
  readonly preflightPins?: SdlPreflightPins
  readonly runInstaller?: SysrootInstaller
}

export async function buildSdl3(
  targets: readonly WasiTarget[] = ALL_SDL3_TARGETS,
  options: BuildSdl3Options = {},
): Promise<BuiltSdl3Artifacts> {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    verifyOfflineSdl3Preflight(archiveDir, targets, options.preflightPins)
  }
  const primaryTarget = targets[0] ?? wasiTarget
  const { env } = ensureWasiConfig(primaryTarget, true, options.runInstaller)
  if (!process.env.WASI_SDK_PATH && env.WASI_SDK_PATH) {
    process.env.WASI_SDK_PATH = env.WASI_SDK_PATH
  }
  const webgpuHeaders = stageWebGpuSdkHeaders()
  const wink = buildWink(primaryTarget, options)
  const wayland = await buildWaylandSdk(targets, options)
  let cachedPatchedDir: string | null = null
  const getPatchedSdlDir = (): string => {
    cachedPatchedDir ??= stagePatchedSdlTree()
    return cachedPatchedDir
  }

  const built: Partial<Record<WasiTarget, BuiltSdl3Target>> = {}
  for (const target of targets) {
    built[target] = buildSdl3Target(
      target,
      getPatchedSdlDir,
      wayland,
      wink.includeDir,
      webgpuHeaders,
    )
  }
  return { wayland, targets: built }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const result = await buildSdl3()
  console.log(
    JSON.stringify(
      {
        status: "ok",
        targets: Object.fromEntries(
          Object.entries(result.targets).map(([target, info]) => [
            target,
            { libSdl3Path: info?.libSdl3Path, bytes: info?.bytes },
          ]),
        ),
      },
      null,
      2,
    ),
  )
}
