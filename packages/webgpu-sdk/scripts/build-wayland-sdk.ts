import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  releaseDownload,
  runtimeBuildInputs,
  WASI_THREADS_TARGET,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import lockManifest from "../sources.lock.json" with { type: "json" }
import { ensureWasiSysrootConfig, resolveOfflineSysrootEnv } from "./offline-sysroot.ts"

export const packageRoot = resolve(import.meta.dirname, "..")
export const repoRoot = resolve(packageRoot, "../..")
export const runtimePackageRoot = realpathSync(runtimeBuildInputs().root)
export const waylandSdkInputsDir = join(runtimePackageRoot, "tooling/program/wayland-sdk")
export const waylandBuildDir = join(packageRoot, ".build/wayland-sdk")
export const waylandIncludeDir = join(waylandBuildDir, "include")
export const waylandCacheDir = join(repoRoot, ".waffle-cache/wayland-sdk")

interface UpstreamPin {
  readonly url: string
  readonly sha256: string
}

interface WaylandSourcesJson {
  readonly wayland: UpstreamPin
  readonly "wayland-protocols": UpstreamPin
}

const WAYLAND_CLIENT_SRCS = [
  "wayland-util.c",
  "wayland-os.c",
  "connection.c",
  "wayland-client.c",
] as const

const WAYLAND_PUBLIC_HEADERS = [
  "src/wayland-client.h",
  "src/wayland-client-core.h",
  "src/wayland-util.h",
] as const

export const ALL_WASI_TARGETS: readonly WasiTarget[] = [wasiTarget, WASI_THREADS_TARGET]

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function readWaylandSourcesJson(): WaylandSourcesJson {
  const path = join(waylandSdkInputsDir, "sources.json")
  assert.ok(existsSync(path), `Missing packaged Wayland SDK sources.json at ${path}`)
  return JSON.parse(readFileSync(path, "utf8")) as WaylandSourcesJson
}

function resolveVerifiedProtocolXml(): string {
  const pin = lockManifest.protocols.waffleWebgpuV1
  const xmlPath = join(packageRoot, pin.localPath)
  assert.ok(existsSync(xmlPath), `Missing pinned protocol XML: ${xmlPath}`)
  const bytes = readFileSync(xmlPath)
  assert.equal(bytes.byteLength, pin.bytes, "waffle-webgpu-v1.xml byte length mismatch")
  assert.equal(sha256Hex(bytes), pin.sha256, "waffle-webgpu-v1.xml SHA-256 mismatch")
  return xmlPath
}

async function ensureVerifiedTarball(label: string, pin: UpstreamPin): Promise<string> {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    const candidates = [
      join(archiveDir, `${pin.sha256}.tar.gz`),
      join(archiveDir, `${pin.sha256}.archive`),
      join(archiveDir, `${pin.sha256}-${label}.tar.gz`),
    ]
    const offlinePath = candidates.find((candidate) => existsSync(candidate))
    assert.ok(
      offlinePath,
      `Strict offline mode (WAFFLE_UPSTREAM_ARCHIVE_DIR=${archiveDir}): missing pinned ${label} archive (${pin.sha256})`,
    )
    const bytes = readFileSync(offlinePath)
    assert.equal(sha256Hex(bytes), pin.sha256, `${label} offline archive checksum mismatch`)
    return offlinePath
  }
  mkdirSync(waylandCacheDir, { recursive: true })
  const fileName = `${pin.sha256}-${label}.tar.gz`
  const cachedPath = join(waylandCacheDir, fileName)
  if (existsSync(cachedPath) && sha256Hex(readFileSync(cachedPath)) === pin.sha256) {
    return cachedPath
  }
  const response = await releaseDownload(pin.url, { expectedSha256: pin.sha256 })
  assert.ok(response.ok, `Failed to download ${pin.url}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(sha256Hex(bytes), pin.sha256, `${label} downloaded archive checksum mismatch`)
  writeFileSync(cachedPath, bytes)
  return cachedPath
}

function extractTarball(archivePath: string, destDir: string): void {
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })
  execFileSync("tar", ["-xzf", archivePath, "--strip-components=1", "-C", destDir])
}

function readWaylandVersion(waylandDir: string): string {
  const meson = readFileSync(join(waylandDir, "meson.build"), "utf8")
  const match = meson.match(/^\s*version:\s*'(\d+\.\d+\.\d+(?:-[\w.]+)?)'/m)
  assert.ok(match && match[1], "Failed to parse Wayland version from meson.build")
  return match[1]
}

function buildWaylandScanner(waylandDir: string, version: string): string {
  const srcDir = join(waylandDir, "src")
  const parts = version.split(".")
  const major = parts[0] ?? "1"
  const minor = parts[1] ?? "0"
  const micro = parts[2] ?? "0"
  const versionHeader = readFileSync(join(srcDir, "wayland-version.h.in"), "utf8")
    .replace("@WAYLAND_VERSION_MAJOR@", major)
    .replace("@WAYLAND_VERSION_MINOR@", minor)
    .replace("@WAYLAND_VERSION_MICRO@", micro)
    .replace("@WAYLAND_VERSION@", version)
  writeFileSync(join(waylandIncludeDir, "wayland-version.h"), versionHeader)

  const scannerBin = join(waylandBuildDir, "wayland-scanner")
  const expatFlags = execFileSync("pkg-config", ["--cflags", "--libs", "expat"], {
    encoding: "utf8",
  })
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0)
  if (spawnSync("pkg-config", ["--atleast-version=2.9.0", "expat"]).status === 0) {
    expatFlags.push("-DHAVE_EXPAT_64BIT_API=1")
  }
  execFileSync(
    "cc",
    [
      "-O2",
      "-DHAVE_STRNDUP=1",
      `-I${waylandIncludeDir}`,
      join(srcDir, "scanner.c"),
      join(srcDir, "wayland-util.c"),
      "-o",
      scannerBin,
    ].concat(expatFlags),
    { stdio: "inherit" },
  )
  return scannerBin
}

export interface PreparedWaylandSdk {
  readonly includeDir: string
  readonly buildDir: string
  readonly waffleWebgpuProtocolC: string
  readonly xdgShellProtocolC: string
  readonly libDirForTarget: (target: WasiTarget) => string
}

function ensureWasiSysroot(target: WasiTarget) {
  return ensureWasiSysrootConfig({ target, cpp: false })
}

function buildWaylandArchivesForTarget(target: WasiTarget, waylandDir: string): string {
  const { cfg, env } = ensureWasiSysroot(target)
  const outDir = join(waylandBuildDir, target)
  mkdirSync(outDir, { recursive: true })
  const targetFlags = [`--target=${cfg.target}`, `--sysroot=${cfg.sysroot}`]
  const baseFlags = cfg.cFlags.concat(
    targetFlags,
    "-O2",
    "-D_WASI_EMULATED_MMAN",
    "-ffunction-sections",
    "-fdata-sections",
    `-I${waylandIncludeDir}`,
    `-I${join(waylandSdkInputsDir, "ffi")}`,
    `-I${join(waylandSdkInputsDir, "build-include")}`,
  )
  const compileObj = (sourcePath: string): string => {
    const objPath = join(outDir, `${basename(dirname(sourcePath))}-${basename(sourcePath, ".c")}.o`)
    execFileSync(cfg.linker, baseFlags.concat("-c", sourcePath, "-o", objPath), {
      env,
      stdio: "inherit",
    })
    return objPath
  }
  const makeArchive = (libName: string, sources: readonly string[]): string => {
    const archivePath = join(outDir, `lib${libName}.a`)
    const objects = sources.map((sourcePath) => compileObj(sourcePath))
    rmSync(archivePath, { force: true })
    execFileSync(join(cfg.sdk, "bin/llvm-ar"), ["rcs", archivePath].concat(objects), {
      env,
      stdio: "inherit",
    })
    return archivePath
  }

  makeArchive("ffi", [join(waylandSdkInputsDir, "ffi/ffi.c")])
  const clientSources = WAYLAND_CLIENT_SRCS.map((file) => join(waylandDir, "src", file)).concat(
    join(waylandBuildDir, "wayland-protocol.c"),
  )
  makeArchive("wayland-client", clientSources)
  return outDir
}

export async function buildWaylandSdk(
  targets: readonly WasiTarget[] = ALL_WASI_TARGETS,
): Promise<PreparedWaylandSdk> {
  mkdirSync(waylandIncludeDir, { recursive: true })
  const sources = readWaylandSourcesJson()
  const protocolXml = resolveVerifiedProtocolXml()

  const [waylandTar, protocolsTar] = await Promise.all([
    ensureVerifiedTarball("wayland", sources.wayland),
    ensureVerifiedTarball("wayland-protocols", sources["wayland-protocols"]),
  ])
  if (process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR !== undefined) {
    for (const target of targets) {
      resolveOfflineSysrootEnv({ target, cpp: false })
    }
  }

  const waylandDir = join(waylandBuildDir, "wayland")
  const protocolsDir = join(waylandBuildDir, "wayland-protocols")
  extractTarball(waylandTar, waylandDir)
  extractTarball(protocolsTar, protocolsDir)

  copyFileSync(join(waylandSdkInputsDir, "build-include/config.h"), join(waylandDir, "config.h"))
  for (const relPath of WAYLAND_PUBLIC_HEADERS) {
    copyFileSync(join(waylandDir, relPath), join(waylandIncludeDir, basename(relPath)))
  }

  const version = readWaylandVersion(waylandDir)
  const scannerBin = buildWaylandScanner(waylandDir, version)

  const coreXml = join(waylandDir, "protocol/wayland.xml")
  const xdgXml = join(protocolsDir, "stable/xdg-shell/xdg-shell.xml")
  const waffleWebgpuProtocolC = join(waylandBuildDir, "waffle-webgpu-v1-client-protocol.c")
  const xdgShellProtocolC = join(waylandBuildDir, "xdg-shell-client-protocol.c")

  execFileSync(scannerBin, [
    "client-header",
    coreXml,
    join(waylandIncludeDir, "wayland-client-protocol.h"),
  ])
  execFileSync(scannerBin, ["public-code", coreXml, join(waylandBuildDir, "wayland-protocol.c")])
  execFileSync(scannerBin, [
    "client-header",
    xdgXml,
    join(waylandIncludeDir, "xdg-shell-client-protocol.h"),
  ])
  execFileSync(scannerBin, ["private-code", xdgXml, xdgShellProtocolC])
  execFileSync(scannerBin, [
    "client-header",
    protocolXml,
    join(waylandIncludeDir, "waffle-webgpu-v1-client-protocol.h"),
  ])
  execFileSync(scannerBin, ["private-code", protocolXml, waffleWebgpuProtocolC])

  for (const target of targets) {
    buildWaylandArchivesForTarget(target, waylandDir)
  }

  return {
    includeDir: waylandIncludeDir,
    buildDir: waylandBuildDir,
    waffleWebgpuProtocolC,
    xdgShellProtocolC,
    libDirForTarget: (target) => join(waylandBuildDir, target),
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  await buildWaylandSdk()
}
