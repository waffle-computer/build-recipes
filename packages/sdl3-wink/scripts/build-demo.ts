import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { PROGRAM_MAX_MEMORY_BYTES, wasiTarget } from "@waffle-os/runtime/tooling"
import { buildWebGpuSdk, type BuiltWebGpuSdk } from "../../webgpu-sdk/scripts/build-sdk.ts"
import { buildWink, type BuiltWinkArtifact } from "../../wink/scripts/build-wink.ts"
import { buildSdl3, type BuiltSdl3Artifacts } from "./build-sdl3.ts"
import { demoOutDir, ensureWasiConfig, fileByteSize, packageRoot } from "./common.ts"

const DEMO_STACK_BYTES = 16 * 1024 * 1024
const FORBIDDEN_DEMO_INCLUDES = /#include\s*[<"](?:wink|wayland|waffle_webgpu)/

const DEMO_CFLAGS = [
  "-std=c11",
  "-O2",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-ffunction-sections",
  "-fdata-sections",
  "-D_WASI_EMULATED_MMAN",
  "-D_WASI_EMULATED_SIGNAL",
  "-D_WASI_EMULATED_PROCESS_CLOCKS",
  "-D_WASI_EMULATED_GETPID",
] as const

export interface BuiltSdl3Demo {
  readonly sdl3: BuiltSdl3Artifacts
  readonly wink: BuiltWinkArtifact
  readonly sdk: BuiltWebGpuSdk
  readonly studioWasm: string
  readonly sizes: {
    readonly libSdl3Bytes: number
    readonly studioWasmBytes: number
  }
}

function linkSdl3WasiProgram(
  cfg: ReturnType<typeof ensureWasiConfig>["cfg"],
  env: NodeJS.ProcessEnv,
  srcPath: string,
  outName: string,
  includeDirs: readonly string[],
  libs: readonly string[],
): string {
  mkdirSync(demoOutDir, { recursive: true })
  const objPath = join(demoOutDir, `${outName}.o`)
  const wasmPath = join(demoOutDir, `${outName}.wasm`)

  const cacheInputs = [srcPath, import.meta.filename].concat(libs)
  if (!isOutputUpToDate(wasmPath, cacheInputs)) {
    const targetFlags = [`--target=${cfg.target}`, `--sysroot=${cfg.sysroot}`]
    const includeFlags = includeDirs.map((dir) => `-I${dir}`)
    const cFlags = cfg.cFlags.concat(
      targetFlags,
      DEMO_CFLAGS,
      includeFlags,
      "-c",
      srcPath,
      "-o",
      objPath,
    )
    execFileSync(cfg.linker, cFlags, { env, stdio: "inherit" })

    const cxxLinker = join(cfg.sdk, "bin/clang++")
    const linkArgs = targetFlags.concat(
      "-fno-exceptions",
      objPath,
      libs,
      "-lwasi-emulated-mman",
      "-lwasi-emulated-signal",
      "-lwasi-emulated-process-clocks",
      "-lm",
      cfg.cLinkFlags,
      `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`,
      `-Wl,-z,stack-size=${DEMO_STACK_BYTES}`,
      "-Wl,--gc-sections",
      "-Wl,--strip-all",
      "-o",
      wasmPath,
    )
    execFileSync(cxxLinker, linkArgs, { env, stdio: "inherit" })
  }

  assert.ok(existsSync(wasmPath), `Expected linked binary at ${wasmPath}`)
  return wasmPath
}

function collectDemoLibs(
  sdlTarget: NonNullable<BuiltSdl3Artifacts["targets"][typeof wasiTarget]>,
  wink: BuiltWinkArtifact,
  sdk: BuiltWebGpuSdk,
  sdl3: BuiltSdl3Artifacts,
): readonly string[] {
  const targetWebGpu = sdk.targets[wasiTarget]
  const targetWayland = sdl3.wayland.targets[wasiTarget]
  assert.ok(targetWayland, `Missing Wayland SDK archives for ${wasiTarget}`)
  return [
    sdlTarget.libSdl3Path,
    wink.libWinkPath,
    wink.libWinkTintPath,
    targetWebGpu.waylandLib,
    targetWebGpu.webgpuLib,
    targetWayland.waylandCursorLib,
    targetWayland.waylandClientLib,
    targetWayland.xkbcommonLib,
    targetWayland.ffiLib,
  ]
}

export function buildSdl3ContractTestWasm(demo: BuiltSdl3Demo): string {
  const { cfg, env } = ensureWasiConfig(wasiTarget, true)
  const sdlTarget = demo.sdl3.targets[wasiTarget]
  assert.ok(sdlTarget, `Missing built libSDL3.a for ${wasiTarget}`)
  const libs = collectDemoLibs(sdlTarget, demo.wink, demo.sdk, demo.sdl3)
  const includeDirs = [sdlTarget.includeDir, demo.wink.includeDir].concat(demo.sdk.includeDirs)
  const srcPath = join(packageRoot, "tests/sdl3_gl_contract_test.c")
  return linkSdl3WasiProgram(cfg, env, srcPath, "sdl3-gl-contract-test", includeDirs, libs)
}

function isOutputUpToDate(outPath: string, inputs: readonly string[]): boolean {
  if (!existsSync(outPath)) return false
  const outMtime = statSync(outPath).mtimeMs
  for (const input of inputs) {
    if (!existsSync(input) || statSync(input).mtimeMs > outMtime) return false
  }
  return true
}

export async function buildSdl3Demo(): Promise<BuiltSdl3Demo> {
  const { cfg, env } = ensureWasiConfig(wasiTarget, true)
  if (!process.env.WASI_SDK_PATH && env.WASI_SDK_PATH) {
    process.env.WASI_SDK_PATH = env.WASI_SDK_PATH
  }

  const sdk = await buildWebGpuSdk([wasiTarget])
  const wink = buildWink()
  const sdl3 = await buildSdl3([wasiTarget])
  const sdlTarget = sdl3.targets[wasiTarget]
  assert.ok(sdlTarget, `Missing built libSDL3.a for ${wasiTarget}`)

  const demoSrc = join(packageRoot, "demos/sdl3_gl_studio.c")
  const sourceText = readFileSync(demoSrc, "utf8")
  assert.equal(
    sourceText.match(FORBIDDEN_DEMO_INCLUDES),
    null,
    "sdl3_gl_studio.c must use only public SDL3 headers (zero direct Wink/Wayland includes)",
  )

  const libs = collectDemoLibs(sdlTarget, wink, sdk, sdl3)
  const wasmPath = linkSdl3WasiProgram(
    cfg,
    env,
    demoSrc,
    "sdl3-gl-studio",
    [sdlTarget.includeDir],
    libs,
  )

  return {
    sdl3,
    wink,
    sdk,
    studioWasm: wasmPath,
    sizes: {
      libSdl3Bytes: sdlTarget.bytes,
      studioWasmBytes: fileByteSize(wasmPath),
    },
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const built = await buildSdl3Demo()
  console.log(
    JSON.stringify(
      {
        status: "ok",
        studioWasm: built.studioWasm,
        sizes: built.sizes,
      },
      null,
      2,
    ),
  )
}
