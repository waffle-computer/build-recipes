import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs"
import { basename, join } from "node:path"
import { pathToFileURL } from "node:url"
import { PROGRAM_MAX_MEMORY_BYTES, wasiTarget } from "@waffle-os/runtime/tooling"
import { buildWebGpuSdk, type BuiltWebGpuSdk } from "../../webgpu-sdk/scripts/build-sdk.ts"
import { buildRoot, demosOutDir, ensureCppWasiConfig, fileByteSize, packageRoot } from "./common.ts"
import { buildWink, type BuiltWinkArtifact } from "./build-wink.ts"

const WINK_DEMO_STACK_BYTES = 16 * 1024 * 1024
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

export interface BuiltWinkDemos {
  readonly wink: BuiltWinkArtifact
  readonly sdk: BuiltWebGpuSdk
  readonly smokeWasm: string
  readonly gearsWasm: string
  readonly sceneWasm: string
  readonly sizes: {
    readonly libWinkBytes: number
    readonly libWinkTintBytes: number
    readonly smokeWasmBytes: number
    readonly gearsWasmBytes: number
    readonly sceneWasmBytes: number
  }
}

interface LinkDemoSpec {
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
  const { cfg, env } = ensureCppWasiConfig(wasiTarget)
  const targetInfo = sdk.targets[wasiTarget]
  mkdirSync(demosOutDir, { recursive: true })
  const objDir = join(demosOutDir, "obj")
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
    `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`,
    `-Wl,-z,stack-size=${WINK_DEMO_STACK_BYTES}`,
    "-Wl,--gc-sections",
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

export async function buildWinkDemos(): Promise<BuiltWinkDemos> {
  const { env } = ensureCppWasiConfig(wasiTarget)
  if (!process.env.WASI_SDK_PATH && env.WASI_SDK_PATH) {
    process.env.WASI_SDK_PATH = env.WASI_SDK_PATH
  }
  const sdk = await buildWebGpuSdk([wasiTarget])
  const wink = buildWink()
  const mesaTestDir = join(buildRoot, "src/mesa-wink/wink/test")
  const mesaIncludeDir = join(buildRoot, "src/mesa-wink/include")
  assert.ok(
    existsSync(join(mesaTestDir, "wink_smoke.c")),
    `Missing staged wink_smoke.c in ${mesaTestDir}`,
  )

  const smokeWasm = linkWinkDemo(
    {
      name: "wink_smoke",
      sources: [join(packageRoot, "demos/wink_smoke_waffle.c")],
      includeWayland: false,
      extraCFlags: [
        `-I${mesaTestDir}`,
        `-I${mesaIncludeDir}`,
        "-Wno-unused-function",
        "-Wno-unused-parameter",
      ],
      extraCacheInputs: [join(mesaTestDir, "wink_smoke.c")],
    },
    wink,
    sdk,
  )

  const gearsWasm = linkWinkDemo(
    {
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
      name: "wink-gl33-scene",
      sources: [join(packageRoot, "demos/wink_gl33_scene.c"), sdk.wayland.xdgShellProtocolC],
      includeWayland: true,
      extraCFlags: ["-Wall", "-Wextra", "-Wno-unused-parameter"],
    },
    wink,
    sdk,
  )

  return {
    wink,
    sdk,
    smokeWasm,
    gearsWasm,
    sceneWasm,
    sizes: {
      libWinkBytes: wink.winkBytes,
      libWinkTintBytes: wink.tintBytes,
      smokeWasmBytes: fileByteSize(smokeWasm),
      gearsWasmBytes: fileByteSize(gearsWasm),
      sceneWasmBytes: fileByteSize(sceneWasm),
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
