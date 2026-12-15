import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { WASI_THREADS_TARGET, wasiTarget, type WasiTarget } from "@waffle-os/runtime/tooling"
import { buildWink } from "../../wink/scripts/build-wink.ts"
import { buildWaylandDeps, type BuiltWaylandDeps } from "./build-wayland-deps.ts"
import {
  applyPatchFile,
  buildRoot,
  cloneDirectoryTree,
  ensureWasiConfig,
  fileByteSize,
  isStampCurrent,
  packageRoot,
  resolveNinjaPath,
  resolveSourceCacheDir,
  sdlOutDir,
  sha256File,
  sha256String,
  sourcesLock,
  toolchainFile,
  writeStamp,
} from "./common.ts"

const SDL_FETCH_MARKER = ".waffle-fetched"
const LOCAL_SDL_REF = "/work/projects/references/SDL"
const ATOMIC_INSTRUCTION_PATTERN = /\b(?:memory\.atomic|i32\.atomic|i64\.atomic|atomic\.fence)\b/
const FORBIDDEN_SDL_UNDEFS = /\b(?:dlopen|dlsym|dlclose|wl_egl_window_create|eglGetDisplay)\b/

export interface BuiltSdl3Target {
  readonly target: WasiTarget
  readonly prefixDir: string
  readonly libSdl3Path: string
  readonly includeDir: string
  readonly bytes: number
}

export interface BuiltSdl3Artifacts {
  readonly waylandDeps: BuiltWaylandDeps
  readonly targets: Readonly<Partial<Record<WasiTarget, BuiltSdl3Target>>>
}

function ensureSdlSourceCache(): string {
  const pin = sourcesLock.upstreams.sdl3
  const cacheDir = resolveSourceCacheDir()
  const sdlDir = join(cacheDir, `sdl3-${pin.revision.slice(0, 8)}`)
  if (existsSync(join(sdlDir, SDL_FETCH_MARKER))) {
    return sdlDir
  }
  mkdirSync(cacheDir, { recursive: true })
  rmSync(sdlDir, { recursive: true, force: true })
  mkdirSync(sdlDir, { recursive: true })

  const hasLocalRef =
    existsSync(join(LOCAL_SDL_REF, ".git")) &&
    spawnSync("git", ["-C", LOCAL_SDL_REF, "cat-file", "-e", `${pin.revision}^{commit}`], {
      stdio: "ignore",
    }).status === 0

  if (hasLocalRef) {
    const tar = execFileSync(
      "git",
      ["-C", LOCAL_SDL_REF, "archive", "--format=tar", pin.revision],
      { maxBuffer: 512 * 1024 * 1024 },
    )
    execFileSync("tar", ["-xf", "-", "-C", sdlDir], {
      input: tar,
      stdio: ["pipe", "inherit", "inherit"],
    })
  } else {
    execFileSync("git", ["-C", sdlDir, "init", "-q"], { stdio: "inherit" })
    execFileSync(
      "git",
      ["-C", sdlDir, "fetch", "-q", "--depth", "1", pin.repository, pin.revision],
      {
        stdio: "inherit",
      },
    )
    execFileSync("git", ["-C", sdlDir, "checkout", "-q", "FETCH_HEAD"], { stdio: "inherit" })
  }
  writeFileSync(join(sdlDir, SDL_FETCH_MARKER), `${pin.revision}\n`)
  return sdlDir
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
): string {
  const patchHashes = sourcesLock.upstreams.sdl3.patches.map((relPath) =>
    sha256File(join(packageRoot, relPath)),
  )
  const stagedHashes = sourcesLock.upstreams.sdl3.stagedSources.map((relPath) =>
    sha256File(join(packageRoot, relPath)),
  )
  return sha256String(
    JSON.stringify({
      sdl3: sourcesLock.upstreams.sdl3.revision,
      target,
      patches: patchHashes,
      staged: stagedHashes,
      sdkPath,
      sysrootPath,
      toolchainHash: sha256File(toolchainFile),
      winkHeader: sha256File(join(winkIncludeDir, "wink.h")),
      winkWaffleHeader: sha256File(join(winkIncludeDir, "wink_waffle.h")),
    }),
  )
}

function verifySdlArchiveHygiene(sdkPath: string, archivePath: string, target: WasiTarget): void {
  const llvmNm = join(sdkPath, "bin/llvm-nm")
  const undefs = execFileSync(llvmNm, ["-u", archivePath], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
  const forbidden = undefs.match(FORBIDDEN_SDL_UNDEFS)
  assert.equal(
    forbidden,
    null,
    `libSDL3.a must not reference dynamic loader or EGL symbols, found: ${forbidden?.[0]}`,
  )

  if (target === wasiTarget) {
    const llvmObjdump = join(sdkPath, "bin/llvm-objdump")
    const disasm = execFileSync(llvmObjdump, ["-d", archivePath], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    })
    const atomic = disasm.match(ATOMIC_INSTRUCTION_PATTERN)
    assert.equal(
      atomic,
      null,
      `Single-threaded libSDL3.a must contain zero atomic instructions, found: ${atomic?.[0]}`,
    )
  }
}

function buildSdl3Target(
  target: WasiTarget,
  getPatchedSdlDir: () => string,
  waylandDeps: BuiltWaylandDeps,
  winkIncludeDir: string,
): BuiltSdl3Target {
  const { cfg, env } = ensureWasiConfig(target, true)
  const prefixDir = join(sdlOutDir, target)
  const libSdl3Path = join(prefixDir, "lib/libSDL3.a")
  const includeDir = join(prefixDir, "include")
  const buildKey = computeSdlBuildKey(target, cfg.sdk, cfg.sysroot, winkIncludeDir)

  if (
    isStampCurrent(prefixDir, buildKey) &&
    existsSync(libSdl3Path) &&
    existsSync(join(includeDir, "SDL3/SDL.h"))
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
  const targetWayland = waylandDeps.targets[target]
  assert.ok(targetWayland, `Missing Wayland deps for target ${target}`)
  const webgpuSdkIncludeDir = join(packageRoot, "../webgpu-sdk/include")
  const webgpuStagedIncludeDir = join(packageRoot, "../webgpu-sdk/.build/sdk/include")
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
    `-I${webgpuSdkIncludeDir}`,
    `-I${webgpuStagedIncludeDir}`,
    `-I${waylandDeps.includeDir}`,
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
    `-DWAYLAND_SCANNER=${waylandDeps.waylandScanner}`,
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
  writeStamp(prefixDir, buildKey)

  return {
    target,
    prefixDir,
    libSdl3Path,
    includeDir,
    bytes: fileByteSize(libSdl3Path),
  }
}

export async function buildSdl3(
  targets: readonly WasiTarget[] = [wasiTarget, WASI_THREADS_TARGET],
): Promise<BuiltSdl3Artifacts> {
  const { env } = ensureWasiConfig(wasiTarget, true)
  if (!process.env.WASI_SDK_PATH && env.WASI_SDK_PATH) {
    process.env.WASI_SDK_PATH = env.WASI_SDK_PATH
  }
  const wink = buildWink()
  const waylandDeps = await buildWaylandDeps(targets)
  let cachedPatchedDir: string | null = null
  const getPatchedSdlDir = (): string => {
    cachedPatchedDir ??= stagePatchedSdlTree()
    return cachedPatchedDir
  }

  const built: Partial<Record<WasiTarget, BuiltSdl3Target>> = {}
  for (const target of targets) {
    built[target] = buildSdl3Target(target, getPatchedSdlDir, waylandDeps, wink.includeDir)
  }
  return { waylandDeps, targets: built }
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
