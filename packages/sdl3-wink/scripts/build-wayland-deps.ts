import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  releaseDownload,
  WASI_THREADS_TARGET,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import {
  buildWaylandSdk,
  type PreparedWaylandSdk,
} from "../../webgpu-sdk/scripts/build-wayland-sdk.ts"
import {
  ensureWasiConfig,
  isStampCurrent,
  repoRoot,
  runtimePackageRoot,
  sha256Bytes,
  sha256String,
  waylandDepsOutDir,
  writeStamp,
} from "./common.ts"

const WAYLAND_SDK_INPUTS_DIR = join(runtimePackageRoot, "tooling/program/wayland-sdk")
const WAYLAND_CACHE_DIR = join(repoRoot, ".waffle-cache/wayland-sdk")
const WAYLAND_CURSOR_SRCS = ["wayland-cursor.c", "os-compatibility.c", "xcursor.c"] as const
const EXPECTED_XKB_SOURCE_COUNT = 39

interface UpstreamPin {
  readonly url: string
  readonly sha256: string
}

interface WaylandSourcesJson {
  readonly wayland: UpstreamPin
  readonly libxkbcommon: UpstreamPin
}

export interface TargetWaylandDeps {
  readonly target: WasiTarget
  readonly libDir: string
  readonly pkgConfigDir: string
  readonly waylandClientLib: string
  readonly waylandCursorLib: string
  readonly xkbcommonLib: string
  readonly ffiLib: string
}

export interface BuiltWaylandDeps {
  readonly includeDir: string
  readonly waylandScanner: string
  readonly waylandVersion: string
  readonly xkbcommonVersion: string
  readonly baseWayland: PreparedWaylandSdk
  readonly targets: Readonly<Record<WasiTarget, TargetWaylandDeps>>
}

function readWaylandSourcesJson(): WaylandSourcesJson {
  const path = join(WAYLAND_SDK_INPUTS_DIR, "sources.json")
  assert.ok(existsSync(path), `Missing packaged Wayland SDK sources.json at ${path}`)
  return JSON.parse(readFileSync(path, "utf8")) as WaylandSourcesJson
}

async function ensureVerifiedTarball(label: string, pin: UpstreamPin): Promise<string> {
  mkdirSync(WAYLAND_CACHE_DIR, { recursive: true })
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    const offlinePath = join(archiveDir, `${pin.sha256}.tar.gz`)
    if (existsSync(offlinePath)) {
      assert.equal(
        sha256Bytes(readFileSync(offlinePath)),
        pin.sha256,
        `${label} offline archive checksum mismatch`,
      )
      return offlinePath
    }
  }
  const cachedPath = join(WAYLAND_CACHE_DIR, `${pin.sha256}-${label}.tar.gz`)
  if (existsSync(cachedPath) && sha256Bytes(readFileSync(cachedPath)) === pin.sha256) {
    return cachedPath
  }
  const response = await releaseDownload(pin.url, { expectedSha256: pin.sha256 })
  assert.ok(response.ok, `Failed to download ${pin.url}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(sha256Bytes(bytes), pin.sha256, `${label} downloaded archive checksum mismatch`)
  writeFileSync(cachedPath, bytes)
  return cachedPath
}

function extractTarball(archivePath: string, destDir: string): void {
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })
  execFileSync("tar", ["-xzf", archivePath, "--strip-components=1", "-C", destDir])
}

function parseMesonVersion(dirPath: string): string {
  const meson = readFileSync(join(dirPath, "meson.build"), "utf8")
  const match = meson.match(/^\s*version:\s*'(\d+\.\d+\.\d+(?:-[\w.]+)?)'/m)
  assert.ok(match && match[1], `Failed to parse project version from ${dirPath}/meson.build`)
  return match[1]
}

function collectXkbSources(xkbDir: string): readonly string[] {
  const meson = readFileSync(join(xkbDir, "meson.build"), "utf8")
  const block = meson.match(/libxkbcommon_sources = \[([\s\S]*?)\n\]/)
  assert.ok(block && block[1], "Failed to parse libxkbcommon_sources from meson.build")
  const expanded = block[1].replace("parser_files,", "'src/xkbcomp/parser.c',")
  const sources = Array.from(expanded.matchAll(/^\s*'(src\/[\w/-]+\.c)',/gm), (match) =>
    join(xkbDir, match[1] ?? ""),
  )
  assert.equal(
    new Set(sources).size,
    EXPECTED_XKB_SOURCE_COUNT,
    `Expected ${EXPECTED_XKB_SOURCE_COUNT} libxkbcommon sources`,
  )
  return sources
}

function stageHeaders(baseWayland: PreparedWaylandSdk, xkbDir: string, includeDir: string): void {
  mkdirSync(includeDir, { recursive: true })
  for (const name of readdirSync(baseWayland.includeDir)) {
    if (!name.endsWith(".h")) continue
    copyFileSync(join(baseWayland.includeDir, name), join(includeDir, name))
  }
  const waylandDir = join(baseWayland.buildDir, "wayland")
  copyFileSync(join(waylandDir, "cursor/wayland-cursor.h"), join(includeDir, "wayland-cursor.h"))

  const xkbIncludeDest = join(includeDir, "xkbcommon")
  mkdirSync(xkbIncludeDest, { recursive: true })
  const xkbIncludeSrc = join(xkbDir, "include/xkbcommon")
  for (const name of readdirSync(xkbIncludeSrc)) {
    if (!name.endsWith(".h")) continue
    copyFileSync(join(xkbIncludeSrc, name), join(xkbIncludeDest, name))
  }
}

function writePkgConfigFiles(
  pkgDir: string,
  includeDir: string,
  targetDeps: Omit<TargetWaylandDeps, "pkgConfigDir">,
  waylandVersion: string,
  xkbVersion: string,
): void {
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(
    join(pkgDir, "wayland-client.pc"),
    [
      `includedir=${includeDir}`,
      `libdir=${dirname(targetDeps.waylandClientLib)}`,
      "Name: Wayland Client",
      "Description: Waffle static Wayland client library",
      `Version: ${waylandVersion}`,
      "Cflags: -I${includedir}",
      `Libs: ${targetDeps.waylandClientLib} ${targetDeps.ffiLib}`,
      "",
    ].join("\n"),
  )
  writeFileSync(
    join(pkgDir, "wayland-cursor.pc"),
    [
      `includedir=${includeDir}`,
      `libdir=${targetDeps.libDir}`,
      "Name: Wayland Cursor",
      "Description: Waffle static Wayland cursor library",
      `Version: ${waylandVersion}`,
      "Requires: wayland-client",
      "Cflags: -I${includedir}",
      `Libs: ${targetDeps.waylandCursorLib}`,
      "",
    ].join("\n"),
  )
  writeFileSync(
    join(pkgDir, "xkbcommon.pc"),
    [
      `includedir=${includeDir}`,
      `libdir=${targetDeps.libDir}`,
      "Name: xkbcommon",
      "Description: Waffle static libxkbcommon library",
      `Version: ${xkbVersion}`,
      "Cflags: -I${includedir}",
      `Libs: ${targetDeps.xkbcommonLib}`,
      "",
    ].join("\n"),
  )
}

function buildTargetDeps(
  target: WasiTarget,
  baseWayland: PreparedWaylandSdk,
  xkbDir: string,
  xkbSources: readonly string[],
  includeDir: string,
  waylandVersion: string,
  xkbVersion: string,
): TargetWaylandDeps {
  const { cfg, env } = ensureWasiConfig(target, false)
  const targetDir = join(waylandDepsOutDir, target)
  const objDir = join(targetDir, "obj")
  const pkgConfigDir = join(targetDir, "pkgconfig")
  mkdirSync(objDir, { recursive: true })

  const waylandDir = join(baseWayland.buildDir, "wayland")
  const baseLibDir = baseWayland.libDirForTarget(target)
  const waylandClientLib = join(baseLibDir, "libwayland-client.a")
  const ffiLib = join(baseLibDir, "libffi.a")
  const waylandCursorLib = join(targetDir, "libwayland-cursor.a")
  const xkbcommonLib = join(targetDir, "libxkbcommon.a")

  const stampKey = sha256String(
    JSON.stringify({
      target,
      sdk: cfg.sdk,
      sysroot: cfg.sysroot,
      waylandVersion,
      xkbVersion,
    }),
  )
  if (
    isStampCurrent(targetDir, stampKey) &&
    existsSync(waylandCursorLib) &&
    existsSync(xkbcommonLib)
  ) {
    writePkgConfigFiles(
      pkgConfigDir,
      includeDir,
      { target, libDir: targetDir, waylandClientLib, waylandCursorLib, xkbcommonLib, ffiLib },
      waylandVersion,
      xkbVersion,
    )
    return {
      target,
      libDir: targetDir,
      pkgConfigDir,
      waylandClientLib,
      waylandCursorLib,
      xkbcommonLib,
      ffiLib,
    }
  }

  const targetFlags = [`--target=${cfg.target}`, `--sysroot=${cfg.sysroot}`]
  const commonFlags = cfg.cFlags.concat(
    targetFlags,
    "-O2",
    "-D_WASI_EMULATED_MMAN",
    "-ffunction-sections",
    "-fdata-sections",
    `-I${includeDir}`,
  )
  const llvmAr = join(cfg.sdk, "bin/llvm-ar")

  const compileAndArchive = (
    libPath: string,
    sources: readonly string[],
    extraFlags: readonly string[],
  ): void => {
    const objects = sources.map((srcPath) => {
      const objName = `${basename(dirname(srcPath))}-${basename(srcPath, ".c")}.o`
      const objPath = join(objDir, objName)
      execFileSync(cfg.linker, commonFlags.concat(extraFlags, "-c", srcPath, "-o", objPath), {
        env,
        stdio: "inherit",
      })
      return objPath
    })
    rmSync(libPath, { force: true })
    execFileSync(llvmAr, ["rcs", libPath].concat(objects), { env, stdio: "inherit" })
  }

  const cursorSources = WAYLAND_CURSOR_SRCS.map((name) => join(waylandDir, "cursor", name))
  const cursorFlags = [
    `-I${join(WAYLAND_SDK_INPUTS_DIR, "ffi")}`,
    `-I${join(WAYLAND_SDK_INPUTS_DIR, "build-include")}`,
    `-I${join(waylandDir, "src")}`,
  ]
  compileAndArchive(waylandCursorLib, cursorSources, cursorFlags)

  const xkbFlags = [
    "-std=c11",
    `-I${join(WAYLAND_SDK_INPUTS_DIR, "xkbcommon")}`,
    `-I${xkbDir}`,
    `-I${join(xkbDir, "src")}`,
  ]
  compileAndArchive(xkbcommonLib, xkbSources, xkbFlags)

  const result: TargetWaylandDeps = {
    target,
    libDir: targetDir,
    pkgConfigDir,
    waylandClientLib,
    waylandCursorLib,
    xkbcommonLib,
    ffiLib,
  }
  writePkgConfigFiles(pkgConfigDir, includeDir, result, waylandVersion, xkbVersion)
  writeStamp(targetDir, stampKey)
  return result
}

export async function buildWaylandDeps(
  targets: readonly WasiTarget[] = [wasiTarget, WASI_THREADS_TARGET],
): Promise<BuiltWaylandDeps> {
  const { env } = ensureWasiConfig(wasiTarget, false)
  if (!process.env.WASI_SDK_PATH && env.WASI_SDK_PATH) {
    process.env.WASI_SDK_PATH = env.WASI_SDK_PATH
  }
  const baseWayland = await buildWaylandSdk(targets)
  const sources = readWaylandSourcesJson()
  const xkbTar = await ensureVerifiedTarball("libxkbcommon", sources.libxkbcommon)
  const xkbDir = join(waylandDepsOutDir, "libxkbcommon")
  if (!existsSync(join(xkbDir, "meson.build"))) {
    extractTarball(xkbTar, xkbDir)
  }

  const waylandDir = join(baseWayland.buildDir, "wayland")
  const waylandVersion = parseMesonVersion(waylandDir)
  const xkbcommonVersion = parseMesonVersion(xkbDir)
  const xkbSources = collectXkbSources(xkbDir)
  const includeDir = join(waylandDepsOutDir, "include")
  stageHeaders(baseWayland, xkbDir, includeDir)

  const builtTargets: Partial<Record<WasiTarget, TargetWaylandDeps>> = {}
  for (const target of targets) {
    builtTargets[target] = buildTargetDeps(
      target,
      baseWayland,
      xkbDir,
      xkbSources,
      includeDir,
      waylandVersion,
      xkbcommonVersion,
    )
  }

  const waylandScanner = join(baseWayland.buildDir, "wayland-scanner")
  assert.ok(existsSync(waylandScanner), `Missing wayland-scanner at ${waylandScanner}`)

  return {
    includeDir,
    waylandScanner,
    waylandVersion,
    xkbcommonVersion,
    baseWayland,
    targets: builtTargets as Record<WasiTarget, TargetWaylandDeps>,
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const deps = await buildWaylandDeps()
  console.log(
    JSON.stringify(
      {
        status: "ok",
        waylandVersion: deps.waylandVersion,
        xkbcommonVersion: deps.xkbcommonVersion,
        includeDir: deps.includeDir,
        targets: Object.fromEntries(
          Object.entries(deps.targets).map(([target, info]) => [
            target,
            {
              waylandClientLib: info.waylandClientLib,
              waylandCursorLib: info.waylandCursorLib,
              xkbcommonLib: info.xkbcommonLib,
              ffiLib: info.ffiLib,
            },
          ]),
        ),
      },
      null,
      2,
    ),
  )
}
