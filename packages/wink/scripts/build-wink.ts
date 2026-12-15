import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { wasiTarget } from "@waffle-os/runtime/tooling"
import {
  applyPatchFile,
  buildRoot,
  cloneDirectoryTree,
  ensureCppWasiConfig,
  fileByteSize,
  isStampCurrent,
  packageRoot,
  resolveNinjaPath,
  resolveSourceCacheDir,
  runtimePackageRoot,
  sha256File,
  sha256String,
  sourcesLock,
  winkOutDir,
  writeStamp,
} from "./common.ts"
import { buildTint, type BuiltTintArtifact } from "./build-tint.ts"

const MESA_FETCH_MARKER = ".waffle-fetched"
const LOCAL_MESA_REF = "/work/projects/references/mesa-wink"
const MESON_VENV_PACKAGES = ["meson>=1.4,<2", "mako>=1.1", "pyyaml>=6.0", "packaging>=21"] as const
const FORBIDDEN_EMSCRIPTEN_SYMBOLS = /\b(?:wink_js_|gex_wgpu_jspi_|emscripten_)\w*/
const ATOMIC_INSTRUCTION_PATTERN = /\b(?:memory\.atomic|i32\.atomic|i64\.atomic|atomic\.fence)\b/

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
  readonly outDir: string
  readonly libWinkPath: string
  readonly libWinkTintPath: string
  readonly includeDir: string
  readonly winkBytes: number
  readonly tintBytes: number
  readonly tint: BuiltTintArtifact
}

function ensureMesonVenv(): { readonly mesonBin: string; readonly venvBinDir: string } {
  const venvDir = join(resolveSourceCacheDir(), "meson-venv")
  const mesonBin = join(venvDir, "bin/meson")
  const pythonBin = join(venvDir, "bin/python")
  const check = existsSync(mesonBin)
    ? spawnSync(pythonBin, ["-c", "import mako, yaml, packaging, mesonbuild"], { stdio: "ignore" })
    : { status: 1 }
  if (check.status === 0) {
    return { mesonBin, venvBinDir: join(venvDir, "bin") }
  }
  mkdirSync(dirname(venvDir), { recursive: true })
  execFileSync("uv", ["venv", "--clear", venvDir], { stdio: "inherit" })
  execFileSync(
    "uv",
    ["pip", "install", "--python", pythonBin].concat(Array.from(MESON_VENV_PACKAGES)),
    { stdio: "inherit" },
  )
  assert.ok(existsSync(mesonBin), `Expected meson binary at ${mesonBin}`)
  return { mesonBin, venvBinDir: join(venvDir, "bin") }
}

function ensureMesaSourceCache(): string {
  const pin = sourcesLock.upstreams.mesaWink
  const cacheDir = resolveSourceCacheDir()
  const mesaDir = join(cacheDir, `mesa-wink-${pin.revision.slice(0, 8)}`)
  if (existsSync(join(mesaDir, MESA_FETCH_MARKER))) {
    return mesaDir
  }
  mkdirSync(cacheDir, { recursive: true })
  rmSync(mesaDir, { recursive: true, force: true })
  mkdirSync(mesaDir, { recursive: true })

  const hasLocalRef =
    existsSync(join(LOCAL_MESA_REF, ".git")) &&
    spawnSync("git", ["-C", LOCAL_MESA_REF, "cat-file", "-e", `${pin.revision}^{commit}`], {
      stdio: "ignore",
    }).status === 0

  if (hasLocalRef) {
    /* Read-only export from local reference clone; never modifies /work/projects/references/. */
    const tar = execFileSync(
      "git",
      ["-C", LOCAL_MESA_REF, "archive", "--format=tar", pin.revision],
      {
        maxBuffer: 512 * 1024 * 1024,
      },
    )
    execFileSync("tar", ["-xf", "-", "-C", mesaDir], {
      input: tar,
      stdio: ["pipe", "inherit", "inherit"],
    })
  } else {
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
  writeFileSync(join(mesaDir, MESA_FETCH_MARKER), `${pin.revision}\n`)
  return mesaDir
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
  copyFileSync(
    join(packageRoot, "include/wink_waffle.h"),
    join(root, "webgpu/include/wink_waffle.h"),
  )
  return root
}

function quoteMesonList(items: readonly string[]): string {
  return `[${items.map((item) => `'${item.replace(/'/g, "\\'")}'`).join(", ")}]`
}

function writeWasiCrossFile(
  crossPath: string,
  sdkPath: string,
  sysrootPath: string,
  targetTriple: string,
  tintId: string,
): void {
  const baseArgs = [
    `--target=${targetTriple}`,
    `--sysroot=${sysrootPath}`,
    "-mllvm",
    "-wasm-enable-sjlj",
    "-mllvm",
    "-wasm-use-legacy-eh=false",
    "-D_GNU_SOURCE",
    "-D_POSIX_C_SOURCE=200809L",
    "-D_WASI_EMULATED_MMAN",
    "-D_WASI_EMULATED_SIGNAL",
    "-D_WASI_EMULATED_PROCESS_CLOCKS",
    "-D_WASI_EMULATED_GETPID",
    `-DGEX_TINT_ID="${tintId}"`,
  ]
  const cppArgs = baseArgs.concat("-fno-exceptions", "-fno-rtti")
  const linkArgs = [
    `--target=${targetTriple}`,
    `--sysroot=${sysrootPath}`,
    "-Wl,-mllvm,-wasm-enable-sjlj",
    "-Wl,-mllvm,-wasm-use-legacy-eh=false",
    "--no-wasm-opt",
  ]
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

function verifyWinkArchiveHygiene(sdkPath: string, archivePath: string): void {
  const llvmNm = join(sdkPath, "bin/llvm-nm")
  const llvmObjdump = join(sdkPath, "bin/llvm-objdump")
  const undefs = execFileSync(llvmNm, ["-u", archivePath], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
  const forbidden = undefs.match(FORBIDDEN_EMSCRIPTEN_SYMBOLS)
  assert.equal(
    forbidden,
    null,
    `libwink.a must not reference Emscripten/JSPI symbols, found: ${forbidden?.[0]}`,
  )
  const disasm = execFileSync(llvmObjdump, ["-d", archivePath], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  })
  const atomic = disasm.match(ATOMIC_INSTRUCTION_PATTERN)
  assert.equal(
    atomic,
    null,
    `Single-threaded libwink.a must contain zero atomic instructions, found: ${atomic?.[0]}`,
  )
}

function computeWinkBuildKey(sdkPath: string, sysrootPath: string, tintBytes: number): string {
  const patchHashes = sourcesLock.upstreams.mesaWink.patches.map((relPath) =>
    sha256File(join(packageRoot, relPath)),
  )
  return sha256String(
    JSON.stringify({
      mesaWink: sourcesLock.upstreams.mesaWink.revision,
      patches: patchHashes,
      winkWaffleC: sha256File(join(packageRoot, "src/wink_waffle.c")),
      winkWaffleH: sha256File(join(packageRoot, "include/wink_waffle.h")),
      sdkPath,
      sysrootPath,
      tintBytes,
    }),
  )
}

export function buildWink(): BuiltWinkArtifact {
  const tint = buildTint()
  const { cfg, env } = ensureCppWasiConfig(wasiTarget)
  const buildKey = computeWinkBuildKey(cfg.sdk, cfg.sysroot, tint.bytes)
  const libWinkPath = join(winkOutDir, "libwink.a")
  const includeDir = join(winkOutDir, "include")

  if (
    isStampCurrent(winkOutDir, buildKey) &&
    existsSync(libWinkPath) &&
    existsSync(join(includeDir, "wink.h")) &&
    existsSync(join(includeDir, "wink_waffle.h"))
  ) {
    return {
      outDir: winkOutDir,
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
  }

  const cachedMesa = ensureMesaSourceCache()
  const patchedMesaDir = join(buildRoot, "src/mesa-wink")
  cloneDirectoryTree(cachedMesa, patchedMesaDir)
  for (const relPatch of sourcesLock.upstreams.mesaWink.patches) {
    applyPatchFile(patchedMesaDir, join(packageRoot, relPatch))
  }

  const webgpuRoot = stageWebGpuIncludeRoot()
  const crossFile = join(buildRoot, "wasi.cross.ini")
  const tintId = `waffle-wink-tint-${sourcesLock.upstreams.dawn.revision.slice(0, 8)}`
  writeWasiCrossFile(crossFile, cfg.sdk, cfg.sysroot, cfg.target, tintId)

  const mesonBuildDir = join(buildRoot, "meson-wink")
  const mesonArgs = [
    "setup",
    mesonBuildDir,
    patchedMesaDir,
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
    "-Dgex-wasm-threads=disabled",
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

  const winkWaffleObj = join(buildRoot, "wink_waffle.o")
  const webgpuSdkIncludeDir = join(packageRoot, "../webgpu-sdk/include")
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
      `-I${join(webgpuRoot, "webgpu/include")}`,
      `-I${join(packageRoot, "include")}`,
      `-I${webgpuSdkIncludeDir}`,
      "-c",
      join(packageRoot, "src/wink_waffle.c"),
      "-o",
      winkWaffleObj,
    ),
    { env: toolEnv, stdio: "inherit" },
  )

  mkdirSync(includeDir, { recursive: true })
  rmSync(libWinkPath, { force: true })
  const llvmAr = join(cfg.sdk, "bin/llvm-ar")
  execFileSync(llvmAr, ["rcs", libWinkPath, winkRelocObj, winkWaffleObj], {
    env: toolEnv,
    stdio: "inherit",
  })

  verifyWinkArchiveHygiene(cfg.sdk, libWinkPath)

  copyFileSync(
    join(patchedMesaDir, "src/gallium/targets/wink-wasm/wink.h"),
    join(includeDir, "wink.h"),
  )
  copyFileSync(join(packageRoot, "include/wink_waffle.h"), join(includeDir, "wink_waffle.h"))
  writeStamp(winkOutDir, buildKey)

  return {
    outDir: winkOutDir,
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
  const result = buildWink()
  console.log(
    JSON.stringify(
      {
        status: "ok",
        libWinkPath: result.libWinkPath,
        winkBytes: result.winkBytes,
        libWinkTintPath: result.libWinkTintPath,
        tintBytes: result.tintBytes,
      },
      null,
      2,
    ),
  )
}
