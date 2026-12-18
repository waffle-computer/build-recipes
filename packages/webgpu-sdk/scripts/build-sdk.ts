import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync } from "node:fs"
import { basename, join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  PROGRAM_MAX_MEMORY_BYTES,
  WASI_THREADS_TARGET,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import {
  builtLibraryNotices,
  installLibraryNotices,
  licenseFileSection,
} from "../../../tools/notices/installed-notices.ts"
import lockManifest from "../sources.lock.json" with { type: "json" }
import {
  ALL_WASI_TARGETS,
  buildWaylandSdk,
  packageRoot,
  runtimePackageRoot,
  verifyZeroAtomicInstructions,
  type PreparedWaylandSdk,
} from "./build-wayland-sdk.ts"
import { ensureWasiSysrootConfig } from "./offline-sysroot.ts"

export const sdkBuildDir = join(packageRoot, ".build/sdk")
export const stagedIncludeDir = join(sdkBuildDir, "include")
export const gpuGeneratedDir = join(runtimePackageRoot, "browser/gpu/generated")
export const gpuUpstreamDir = join(runtimePackageRoot, "browser/gpu/upstream")
export const sdkPublicIncludeDir = join(packageRoot, "include")
export const sdkSrcDir = join(packageRoot, "src")
export const sdkDemosDir = join(packageRoot, "demos")

export const WEBGPU_NOTICES_LIBRARY = "webgpu-sdk"

const CORE_C_SOURCES = [
  "connection.c",
  "futures.c",
  "payload_queue.c",
  "buffer.c",
  "encoder.c",
  "surface.c",
  "objects_instance.c",
  "objects_resources.c",
] as const

const THREAD_MAX_MEMORY_BYTES = 32 * 1024 * 1024

const STRICT_C11_FLAGS = [
  "-std=c11",
  "-O2",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-Wno-unused-function",
  "-ffunction-sections",
  "-fdata-sections",
] as const

export interface BuiltTargetArchives {
  readonly target: WasiTarget
  readonly outDir: string
  readonly webgpuLib: string
  readonly waylandLib: string
  readonly waylandClientLib: string
  readonly ffiLib: string
}

export interface StagedWebGpuSdkHeaders {
  readonly stagedIncludeDir: string
  readonly publicIncludeDir: string
  readonly generatedIncludeDir: string
  readonly includeDirs: readonly string[]
  readonly inputFiles: readonly string[]
}

export interface BuiltWebGpuSdk {
  readonly includeDirs: readonly string[]
  readonly wayland: PreparedWaylandSdk
  readonly targets: Readonly<Record<WasiTarget, BuiltTargetArchives>>
}

export function stageWebGpuSdkHeaders(): StagedWebGpuSdkHeaders {
  const webgpuDir = join(stagedIncludeDir, "webgpu")
  mkdirSync(webgpuDir, { recursive: true })
  const srcHeader = join(gpuUpstreamDir, "webgpu.h")
  const wireHeader = join(gpuGeneratedDir, "waffle_gpu_wire.h")
  const publicWebGpuHeader = join(sdkPublicIncludeDir, "waffle_webgpu.h")
  const publicWaylandHeader = join(sdkPublicIncludeDir, "waffle_webgpu_wayland.h")
  assert.ok(existsSync(srcHeader), `Missing packaged webgpu.h at ${srcHeader}`)
  assert.ok(existsSync(wireHeader), `Missing generated waffle_gpu_wire.h in ${gpuGeneratedDir}`)
  assert.ok(existsSync(publicWebGpuHeader), `Missing public header at ${publicWebGpuHeader}`)
  assert.ok(existsSync(publicWaylandHeader), `Missing public header at ${publicWaylandHeader}`)
  copyFileSync(srcHeader, join(webgpuDir, "webgpu.h"))
  return {
    stagedIncludeDir,
    publicIncludeDir: sdkPublicIncludeDir,
    generatedIncludeDir: gpuGeneratedDir,
    includeDirs: [stagedIncludeDir, gpuGeneratedDir, sdkPublicIncludeDir],
    inputFiles: [srcHeader, wireHeader, publicWebGpuHeader, publicWaylandHeader],
  }
}

function ensureTargetConfig(target: WasiTarget) {
  return ensureWasiSysrootConfig({ target, cpp: false })
}

/** The package's, runtime's and webgpu.h's licenses, and the notice in that header. */
function installWebGpuNotices(outDir: string): void {
  const ownLicenses = [
    licenseFileSection("@waffle-os/webgpu-sdk", join(packageRoot, "LICENSE")),
    licenseFileSection("@waffle-os/runtime", join(runtimePackageRoot, "LICENSE")),
  ]
  installLibraryNotices(
    outDir,
    WEBGPU_NOTICES_LIBRARY,
    ownLicenses.concat(
      builtLibraryNotices({
        name: WEBGPU_NOTICES_LIBRARY,
        packageRoot,
        upstreams: [{ name: "webgpu.h", ...lockManifest.webgpuHeaders }],
        sourceDir: gpuUpstreamDir,
        buildDir: gpuGeneratedDir,
        includeDir: stagedIncludeDir,
        // The rest of what it compiles is the package's and the runtime's own.
        compiled: [],
        inputs: [],
      }),
    ),
  )
}

function compileAndArchiveTarget(
  target: WasiTarget,
  wayland: PreparedWaylandSdk,
): BuiltTargetArchives {
  const { cfg, env } = ensureTargetConfig(target)
  const outDir = join(sdkBuildDir, target)
  mkdirSync(outDir, { recursive: true })

  const targetFlags = [`--target=${cfg.target}`, `--sysroot=${cfg.sysroot}`]
  const commonFlags = cfg.cFlags.concat(
    targetFlags,
    STRICT_C11_FLAGS,
    `-I${stagedIncludeDir}`,
    `-I${gpuGeneratedDir}`,
    `-I${sdkPublicIncludeDir}`,
    `-I${sdkSrcDir}`,
  )

  const compileOne = (sourcePath: string, extraFlags: readonly string[] = []): string => {
    const objPath = join(outDir, `${basename(sourcePath, ".c")}.o`)
    execFileSync(cfg.linker, commonFlags.concat(extraFlags, "-c", sourcePath, "-o", objPath), {
      env,
      stdio: "inherit",
    })
    return objPath
  }

  const llvmAr = join(cfg.sdk, "bin/llvm-ar")
  const llvmObjdump = join(cfg.sdk, "bin/llvm-objdump")

  const coreObjs = CORE_C_SOURCES.map((file) => compileOne(join(sdkSrcDir, file)))
  const webgpuLib = join(outDir, "libwaffle-webgpu.a")
  rmSync(webgpuLib, { force: true })
  execFileSync(llvmAr, ["rcs", webgpuLib].concat(coreObjs), { env, stdio: "inherit" })

  const waylandFlags = [`-I${wayland.includeDir}`]
  const waylandObjs = [
    compileOne(join(sdkSrcDir, "wayland/wayland_surface.c"), waylandFlags),
    compileOne(wayland.waffleWebgpuProtocolC, waylandFlags.concat("-Wno-unused-parameter")),
  ]
  const waylandLib = join(outDir, "libwaffle-webgpu-wayland.a")
  rmSync(waylandLib, { force: true })
  execFileSync(llvmAr, ["rcs", waylandLib].concat(waylandObjs), { env, stdio: "inherit" })

  if (target === wasiTarget) {
    verifyZeroAtomicInstructions(llvmObjdump, webgpuLib)
    verifyZeroAtomicInstructions(llvmObjdump, waylandLib)
  }

  installWebGpuNotices(outDir)

  const waylandLibs = wayland.targets[target]
  assert.ok(waylandLibs, `Missing Wayland SDK archives for ${target}`)
  return {
    target,
    outDir,
    webgpuLib,
    waylandLib,
    waylandClientLib: waylandLibs.waylandClientLib,
    ffiLib: waylandLibs.ffiLib,
  }
}

export interface LinkGuestOptions {
  readonly target: WasiTarget
  readonly name: string
  readonly sources: readonly string[]
  readonly includeWayland?: boolean
  readonly extraCFlags?: readonly string[]
  readonly extraLibs?: readonly string[]
  readonly maxMemoryBytes?: number
}

export function linkWebGpuGuest(sdk: BuiltWebGpuSdk, options: LinkGuestOptions): string {
  const { cfg, env } = ensureTargetConfig(options.target)
  const targetInfo = sdk.targets[options.target]
  const outDir = join(sdkBuildDir, "guests", options.target)
  mkdirSync(outDir, { recursive: true })

  const targetFlags = [`--target=${cfg.target}`, `--sysroot=${cfg.sysroot}`]
  const includeFlags = sdk.includeDirs.map((dir) => `-I${dir}`)
  const cFlags = cfg.cFlags.concat(
    targetFlags,
    STRICT_C11_FLAGS,
    includeFlags,
    options.extraCFlags ?? [],
  )

  const objects = options.sources.map((sourcePath, index) => {
    const objPath = join(outDir, `${options.name}-${index}-${basename(sourcePath, ".c")}.o`)
    execFileSync(cfg.linker, cFlags.concat("-c", sourcePath, "-o", objPath), {
      env,
      stdio: "inherit",
    })
    return objPath
  })

  const libs: string[] = []
  if (options.includeWayland) {
    libs.push(
      targetInfo.waylandLib,
      targetInfo.webgpuLib,
      targetInfo.waylandClientLib,
      targetInfo.ffiLib,
    )
  } else {
    libs.push(targetInfo.webgpuLib)
  }
  if (options.extraLibs) {
    libs.push(...options.extraLibs)
  }

  const maxMemory =
    options.maxMemoryBytes ??
    (options.target === WASI_THREADS_TARGET ? THREAD_MAX_MEMORY_BYTES : PROGRAM_MAX_MEMORY_BYTES)
  const memoryFlag =
    options.target === WASI_THREADS_TARGET
      ? `-Wl,--import-memory,--export-memory,--shared-memory,--max-memory=${maxMemory}`
      : `-Wl,--max-memory=${maxMemory}`

  const wasmPath = join(outDir, `${options.name}.wasm`)
  execFileSync(
    cfg.linker,
    targetFlags.concat(
      objects,
      libs,
      "-lwasi-emulated-mman",
      cfg.cLinkFlags,
      memoryFlag,
      "-Wl,--gc-sections",
      "-o",
      wasmPath,
    ),
    { env, stdio: "inherit" },
  )
  return wasmPath
}

export async function buildWebGpuSdk(
  targets: readonly WasiTarget[] = ALL_WASI_TARGETS,
): Promise<BuiltWebGpuSdk> {
  const headers = stageWebGpuSdkHeaders()
  const wayland = await buildWaylandSdk(targets)
  const built: Partial<Record<WasiTarget, BuiltTargetArchives>> = {}
  for (const target of targets) {
    built[target] = compileAndArchiveTarget(target, wayland)
  }
  return {
    includeDirs: headers.includeDirs.concat(wayland.includeDir),
    wayland,
    targets: built as Record<WasiTarget, BuiltTargetArchives>,
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const sdk = await buildWebGpuSdk()
  console.log(
    JSON.stringify(
      {
        status: "ok",
        targets: Object.fromEntries(
          Object.entries(sdk.targets).map(([target, info]) => [
            target,
            { webgpuLib: info.webgpuLib, waylandLib: info.waylandLib },
          ]),
        ),
      },
      null,
      2,
    ),
  )
}
