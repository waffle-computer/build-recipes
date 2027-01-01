import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { pathToFileURL } from "node:url"
import type { PreparedReceipt } from "@waffle-os/runtime"
import {
  PROGRAM_MAX_MEMORY_BYTES,
  WASI_THREADS_TARGET,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { buildWebGpuSdk, type BuiltWebGpuSdk } from "../../webgpu-sdk/scripts/build-sdk.ts"
import {
  ALL_WINK_TARGETS,
  buildRoot,
  demosOutDir,
  ensureCppWasiConfig,
  fileByteSize,
  packageRoot,
} from "./common.ts"
import { buildWink, computeWinkBuildId, type BuiltWinkArtifact } from "./build-wink.ts"

const WINK_DEMO_STACK_BYTES = 16 * 1024 * 1024
const WINK_THREADED_MAIN_STACK_BYTES = 4 * 1024 * 1024
const WINK_THREADED_MAX_MEMORY_BYTES = 192 * 1024 * 1024
const WINK_DEMO_COMMON_CFLAGS = [
  "-std=c11",
  "-O2",
  "-ffunction-sections",
  "-fdata-sections",
  "-D_WASI_EMULATED_MMAN",
  "-D_WASI_EMULATED_SIGNAL",
  "-D_WASI_EMULATED_PROCESS_CLOCKS",
  "-D_WASI_EMULATED_GETPID",
] as const

export interface PreparedThreadedDemo {
  readonly rawWasmPath: string
  readonly preparedWasmPath: string
  readonly receiptPath: string
  readonly receipt: PreparedReceipt
}

export interface BuiltWinkDemos {
  readonly wink: BuiltWinkArtifact
  readonly winkThreads: BuiltWinkArtifact
  readonly sdk: BuiltWebGpuSdk
  readonly smokeWasm: string
  readonly gearsWasm: string
  readonly sceneWasm: string
  readonly blenderCapsWasm: string
  readonly wgslCacheTestWasm: string
  readonly mipCentreTestWasm: string
  readonly mipCentreThreadedTest: PreparedThreadedDemo
  readonly wgslNamesTestWasm: string
  readonly lastFrameTestWasm: string
  readonly threadedTest: PreparedThreadedDemo
  readonly sizes: {
    readonly libWinkBytes: number
    readonly libWinkTintBytes: number
    readonly libWinkThreadsBytes: number
    readonly libWinkTintThreadsBytes: number
    readonly smokeWasmBytes: number
    readonly gearsWasmBytes: number
    readonly sceneWasmBytes: number
    readonly blenderCapsWasmBytes: number
    readonly threadedRawWasmBytes: number
    readonly threadedPreparedWasmBytes: number
  }
}

interface LinkDemoSpec {
  readonly target: WasiTarget
  readonly name: string
  readonly sources: readonly string[]
  readonly includeWayland: boolean
  readonly extraCFlags?: readonly string[]
  readonly extraCacheInputs?: readonly string[]
}

function isDemoUpToDate(wasmPath: string, inputs: readonly string[]): boolean {
  if (!existsSync(wasmPath)) return false
  const outMtime = statSync(wasmPath).mtimeMs
  for (const input of inputs) {
    if (!existsSync(input) || statSync(input).mtimeMs > outMtime) return false
  }
  return true
}

function linkWinkDemo(spec: LinkDemoSpec, wink: BuiltWinkArtifact, sdk: BuiltWebGpuSdk): string {
  const { cfg, env } = ensureCppWasiConfig(spec.target)
  const targetInfo = sdk.targets[spec.target]
  const isThreaded = spec.target === WASI_THREADS_TARGET
  mkdirSync(demosOutDir, { recursive: true })
  const objDir = join(demosOutDir, "obj", spec.target)
  mkdirSync(objDir, { recursive: true })

  const wasmPath = join(demosOutDir, `${spec.name}.wasm`)
  const libs: string[] = [wink.libWinkPath, wink.libWinkTintPath]
  if (spec.includeWayland) {
    libs.push(
      targetInfo.waylandLib,
      targetInfo.webgpuLib,
      targetInfo.waylandClientLib,
      targetInfo.ffiLib,
    )
  } else {
    libs.push(targetInfo.webgpuLib)
  }
  const cacheInputs = spec.sources.concat(
    libs,
    import.meta.filename,
    join(wink.includeDir, "wink.h"),
    join(wink.includeDir, "wink_waffle.h"),
    join(packageRoot, "demos/wink_wayland_common.h"),
    join(packageRoot, "../webgpu-sdk/include/waffle_webgpu.h"),
    join(packageRoot, "../webgpu-sdk/include/waffle_webgpu_wayland.h"),
    spec.extraCacheInputs ?? [],
  )
  if (isDemoUpToDate(wasmPath, cacheInputs)) {
    return wasmPath
  }

  const targetFlags = [`--target=${cfg.target}`, `--sysroot=${cfg.sysroot}`]
  const includeFlags = sdk.includeDirs
    .concat(wink.includeDir, join(packageRoot, "demos"))
    .map((dir) => `-I${dir}`)

  const cFlags = cfg.cFlags.concat(
    targetFlags,
    WINK_DEMO_COMMON_CFLAGS,
    includeFlags,
    spec.extraCFlags ?? [],
  )

  const objects = spec.sources.map((srcPath, index) => {
    const objPath = join(objDir, `${spec.name}-${index}-${basename(srcPath, ".c")}.o`)
    execFileSync(cfg.linker, cFlags.concat("-c", srcPath, "-o", objPath), {
      env,
      stdio: "inherit",
    })
    return objPath
  })

  const memoryFlag = isThreaded
    ? `-Wl,--import-memory,--export-memory,--shared-memory,--max-memory=${WINK_THREADED_MAX_MEMORY_BYTES}`
    : `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`
  const stackBytes = isThreaded ? WINK_THREADED_MAIN_STACK_BYTES : WINK_DEMO_STACK_BYTES
  const cxxLinker = join(cfg.sdk, "bin/clang++")
  const linkArgs = targetFlags.concat(
    "-fno-exceptions",
    objects,
    libs,
    "-lwasi-emulated-mman",
    "-lwasi-emulated-signal",
    "-lwasi-emulated-process-clocks",
    "-lm",
    cfg.cLinkFlags,
    memoryFlag,
    `-Wl,-z,stack-size=${stackBytes}`,
    "-Wl,--gc-sections",
    "-Wl,--strip-all",
    "-o",
    wasmPath,
  )
  execFileSync(cxxLinker, linkArgs, { env, stdio: "inherit" })
  assert.ok(existsSync(wasmPath), `Expected linked wasm at ${wasmPath}`)
  return wasmPath
}

export function buildWinkLifecycleTestWasm(wink: BuiltWinkArtifact, sdk: BuiltWebGpuSdk): string {
  return linkWinkDemo(
    {
      target: wasiTarget,
      name: "wink-lifecycle-test",
      sources: [
        join(packageRoot, "tests/wink_wasi_lifecycle_test.c"),
        sdk.wayland.xdgShellProtocolC,
      ],
      includeWayland: true,
      extraCFlags: ["-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter"],
      extraCacheInputs: [join(packageRoot, "demos/wink_wayland_common.h")],
    },
    wink,
    sdk,
  )
}

async function prepareThreadedDemo(rawWasmPath: string): Promise<PreparedThreadedDemo> {
  const preparedWasmPath = rawWasmPath.replace(/\.wasm$/, ".prepared.wasm")
  const receiptPath = rawWasmPath.replace(/\.wasm$/, ".receipt.json")
  const lockPath = join(packageRoot, "../../waffle-sdk.lock.json")
  if (
    isDemoUpToDate(preparedWasmPath, [rawWasmPath, lockPath]) &&
    isDemoUpToDate(receiptPath, [rawWasmPath, lockPath])
  ) {
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as PreparedReceipt
    return { rawWasmPath, preparedWasmPath, receiptPath, receipt }
  }
  const rawBytes = new Uint8Array(readFileSync(rawWasmPath))
  const prepared = await withPinnedProgramPreparation((prepare) =>
    prepare(basename(rawWasmPath, ".wasm")).prepare(rawBytes),
  )
  writeFileSync(preparedWasmPath, prepared.bytes)
  writeFileSync(receiptPath, JSON.stringify(prepared.operation.receipt, null, 2))
  return {
    rawWasmPath,
    preparedWasmPath,
    receiptPath,
    receipt: prepared.operation.receipt,
  }
}

export async function buildWinkDemos(): Promise<BuiltWinkDemos> {
  const { env } = ensureCppWasiConfig(wasiTarget)
  if (!process.env.WASI_SDK_PATH && env.WASI_SDK_PATH) {
    process.env.WASI_SDK_PATH = env.WASI_SDK_PATH
  }
  const sdk = await buildWebGpuSdk(ALL_WINK_TARGETS)
  const wink = buildWink(wasiTarget)
  const winkThreads = buildWink(WASI_THREADS_TARGET)
  const mesaTestDir = join(buildRoot, "src/mesa-wink/wink/test")
  const mesaIncludeDir = join(buildRoot, "src/mesa-wink/include")
  assert.ok(
    existsSync(join(mesaTestDir, "wink_smoke.c")),
    `Missing staged wink_smoke.c in ${mesaTestDir}`,
  )

  const smokeWasm = linkWinkDemo(
    {
      target: wasiTarget,
      name: "wink_smoke",
      sources: [join(packageRoot, "demos/wink_smoke_waffle.c")],
      includeWayland: false,
      extraCFlags: [
        `-I${mesaTestDir}`,
        `-I${mesaIncludeDir}`,
        "-Wno-unused-function",
        "-Wno-unused-parameter",
      ],
      extraCacheInputs: [join(mesaTestDir, "wink_smoke.c"), join(mesaTestDir, "wink_map_model.h")],
    },
    wink,
    sdk,
  )

  const gearsWasm = linkWinkDemo(
    {
      target: wasiTarget,
      name: "wink-gears",
      sources: [join(packageRoot, "demos/wink_gears.c"), sdk.wayland.xdgShellProtocolC],
      includeWayland: true,
      extraCFlags: ["-Wall", "-Wextra", "-Wno-unused-parameter"],
    },
    wink,
    sdk,
  )

  const sceneWasm = linkWinkDemo(
    {
      target: wasiTarget,
      name: "wink-gl33-scene",
      sources: [join(packageRoot, "demos/wink_gl33_scene.c"), sdk.wayland.xdgShellProtocolC],
      includeWayland: true,
      extraCFlags: ["-Wall", "-Wextra", "-Wno-unused-parameter"],
    },
    wink,
    sdk,
  )

  const blenderCapsWasm = linkWinkDemo(
    {
      target: wasiTarget,
      name: "wink-blender-caps",
      sources: [join(packageRoot, "tests/wink_blender_caps.c")],
      includeWayland: false,
      extraCFlags: ["-Wall", "-Wextra", "-Werror"],
    },
    wink,
    sdk,
  )

  const wgslCacheTestWasm = linkWinkDemo(
    {
      target: wasiTarget,
      name: "wink-wgsl-cache-test",
      sources: [join(packageRoot, "tests/wink_wgsl_cache_test.c")],
      includeWayland: false,
      extraCFlags: ["-Wall", "-Wextra", "-Werror", `-DWINK_BUILD_ID="${computeWinkBuildId()}"`],
    },
    wink,
    sdk,
  )

  const wgslNamesTestWasm = linkWinkDemo(
    {
      target: wasiTarget,
      name: "wink-wgsl-names-test",
      sources: [join(packageRoot, "tests/wink_wgsl_names_test.c")],
      includeWayland: false,
      extraCFlags: [`-I${mesaIncludeDir}`, "-Wall", "-Wextra", "-Werror"],
    },
    wink,
    sdk,
  )

  const lastFrameTestWasm = linkWinkDemo(
    {
      target: wasiTarget,
      name: "wink-last-frame-test",
      sources: [join(packageRoot, "tests/wink_last_frame_test.c"), sdk.wayland.xdgShellProtocolC],
      includeWayland: true,
      extraCFlags: ["-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter"],
      extraCacheInputs: [join(packageRoot, "demos/wink_wayland_common.h")],
    },
    wink,
    sdk,
  )

  const mipCentreTest = {
    sources: [join(packageRoot, "tests/wink_mip_centre_test.c")],
    includeWayland: false,
    extraCFlags: [
      `-I${mesaIncludeDir}`,
      `-I${join(packageRoot, "include")}`,
      "-Wall",
      "-Wextra",
      "-Werror",
    ],
    extraCacheInputs: [join(packageRoot, "include/wink_mip_centre.h")],
  }
  const mipCentreTestWasm = linkWinkDemo(
    { ...mipCentreTest, target: wasiTarget, name: "wink-mip-centre-test" },
    wink,
    sdk,
  )
  const mipCentreThreadedTest = await prepareThreadedDemo(
    linkWinkDemo(
      { ...mipCentreTest, target: WASI_THREADS_TARGET, name: "wink-mip-centre-threaded-test" },
      winkThreads,
      sdk,
    ),
  )

  const threadedRawWasm = linkWinkDemo(
    {
      target: WASI_THREADS_TARGET,
      name: "wink-threaded-test",
      sources: [
        join(packageRoot, "demos/wink_threaded_test.c"),
        join(packageRoot, "demos/wink_threaded_map_test.c"),
        sdk.wayland.xdgShellProtocolC,
      ],
      includeWayland: true,
      extraCFlags: [
        `-I${mesaTestDir}`,
        `-I${mesaIncludeDir}`,
        "-Wall",
        "-Wextra",
        "-Werror",
        "-Wno-unused-parameter",
      ],
      extraCacheInputs: [
        join(mesaTestDir, "wink_map_model.h"),
        join(packageRoot, "demos/wink_threaded_map_test.h"),
      ],
    },
    winkThreads,
    sdk,
  )
  const threadedTest = await prepareThreadedDemo(threadedRawWasm)

  return {
    wink,
    winkThreads,
    sdk,
    smokeWasm,
    gearsWasm,
    sceneWasm,
    blenderCapsWasm,
    wgslCacheTestWasm,
    mipCentreTestWasm,
    mipCentreThreadedTest,
    wgslNamesTestWasm,
    lastFrameTestWasm,
    threadedTest,
    sizes: {
      libWinkBytes: wink.winkBytes,
      libWinkTintBytes: wink.tintBytes,
      libWinkThreadsBytes: winkThreads.winkBytes,
      libWinkTintThreadsBytes: winkThreads.tintBytes,
      smokeWasmBytes: fileByteSize(smokeWasm),
      gearsWasmBytes: fileByteSize(gearsWasm),
      sceneWasmBytes: fileByteSize(sceneWasm),
      blenderCapsWasmBytes: fileByteSize(blenderCapsWasm),
      threadedRawWasmBytes: fileByteSize(threadedRawWasm),
      threadedPreparedWasmBytes: fileByteSize(threadedTest.preparedWasmPath),
    },
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const built = await buildWinkDemos()
  console.log(JSON.stringify({ status: "ok", sizes: built.sizes }, null, 2))
}
