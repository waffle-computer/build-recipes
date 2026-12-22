import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  releaseDownload,
  runtimeBuildInputs,
  WASI_THREADS_TARGET,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import { CHECKOUT_PATH_MAP } from "../../../tools/offline/build-paths.ts"
import {
  cachedUpstreamArchiveFilename,
  GPU_STACK_ARCHIVE_SOURCE,
  upstreamArchiveCacheDir,
} from "../../../tools/offline/upstream-archives.ts"
import {
  builtLibraryNotices,
  installLibraryNotices,
  libraryNoticesPath,
  licenseFileSection,
  noticeToolDigest,
} from "../../../tools/notices/installed-notices.ts"
import lockManifest from "../sources.lock.json" with { type: "json" }
import {
  ensureWasiSysrootConfig,
  resolveOfflineSysrootEnv,
  type SysrootInstaller,
} from "./offline-sysroot.ts"

export const packageRoot = resolve(import.meta.dirname, "..")
export const repoRoot = resolve(packageRoot, "../..")
export const runtimePackageRoot = realpathSync(runtimeBuildInputs().root)
export const waylandSdkInputsDir = join(runtimePackageRoot, "tooling/program/wayland-sdk")
export const waylandBuildDir = join(packageRoot, ".build/wayland-sdk")
export const waylandIncludeDir = join(waylandBuildDir, "include")
const waylandProtocolsDir = join(waylandBuildDir, "wayland-protocols")
const waylandScannerPath = join(waylandBuildDir, "wayland-scanner")
const archiveCacheDir = upstreamArchiveCacheDir(repoRoot, GPU_STACK_ARCHIVE_SOURCE)

export const WAYLAND_NOTICES_LIBRARY = "wayland-sdk"
/** Source directories whose headers the archives compile, inside `waylandBuildDir`. */
const NOTICE_HEADER_DIRS = [
  "wayland/src",
  "wayland/cursor",
  "libxkbcommon/src",
  "libxkbcommon/include",
] as const
const CORE_PROTOCOL_XML = "wayland/protocol/wayland.xml"
const XDG_SHELL_XML = "wayland-protocols/stable/xdg-shell/xdg-shell.xml"

const runtimeLicenseFile = join(runtimePackageRoot, "LICENSE")
const wasiLibcPinFile = join(runtimePackageRoot, "scripts/wasi-libc.json")
const STAMP_FILE = ".waffle-stamp"
const OBJDUMP_MAX_BUFFER_BYTES = 256 * 1024 * 1024
const ATOMIC_INSTRUCTION_PATTERN = /\b(?:memory\.atomic|i32\.atomic|i64\.atomic|atomic\.fence)\b/
const EXPECTED_XKB_SOURCE_COUNT = 39

interface UpstreamPin {
  readonly url: string
  readonly sha256: string
}

const UPSTREAM = {
  wayland: "wayland",
  waylandProtocols: "wayland-protocols",
  libxkbcommon: "libxkbcommon",
} as const

type UpstreamName = (typeof UPSTREAM)[keyof typeof UPSTREAM]

type WaylandSourcesJson = Readonly<Record<UpstreamName, UpstreamPin>>

const UPSTREAM_NAMES: readonly UpstreamName[] = Object.values(UPSTREAM)

const WAYLAND_CLIENT_SRCS = [
  "wayland-util.c",
  "wayland-os.c",
  "connection.c",
  "wayland-client.c",
] as const

const WAYLAND_CURSOR_SRCS = ["wayland-cursor.c", "os-compatibility.c", "xcursor.c"] as const

const WAYLAND_PUBLIC_HEADERS = [
  "src/wayland-client.h",
  "src/wayland-client-core.h",
  "src/wayland-util.h",
  "cursor/wayland-cursor.h",
] as const

export const ALL_WASI_TARGETS: readonly WasiTarget[] = [wasiTarget, WASI_THREADS_TARGET]

export interface WaylandSdkTargetLibs {
  readonly target: WasiTarget
  readonly libDir: string
  /**
   * For `PKG_CONFIG_LIBDIR`. The Waffle CMake toolchain searches for libraries only below
   * `CMAKE_FIND_ROOT_PATH`, so a CMake project that calls `pkg_check_modules` must add `libDir`
   * there, or CMake cannot turn the `-l` flags into archives.
   */
  readonly pkgConfigDir: string
  /** Exact-input key of every archive in `libDir`; consumers fold it into their own keys. */
  readonly inputKey: string
  readonly waylandClientLib: string
  readonly waylandCursorLib: string
  readonly xkbcommonLib: string
  readonly ffiLib: string
}

export interface PreparedWaylandSdk {
  readonly includeDir: string
  readonly waylandScanner: string
  readonly waylandVersion: string
  readonly xkbcommonVersion: string
  readonly waffleWebgpuProtocolC: string
  readonly xdgShellProtocolC: string
  readonly targets: Readonly<Partial<Record<WasiTarget, WaylandSdkTargetLibs>>>
}

export interface BuildWaylandSdkOptions {
  readonly preflightSources?: WaylandSourcesJson
  readonly runInstaller?: SysrootInstaller
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function sha256File(path: string): string {
  return sha256Hex(readFileSync(path))
}

function listFilesRecursive(dir: string): readonly string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted()
}

function hashTree(dir: string): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Array.from(listFilesRecursive(dir), (path) => [relative(dir, path), sha256File(path)]),
  )
}

function readWaylandSourcesJson(): WaylandSourcesJson {
  const path = join(waylandSdkInputsDir, "sources.json")
  assert.ok(existsSync(path), `Missing packaged Wayland SDK sources.json at ${path}`)
  const sources = JSON.parse(readFileSync(path, "utf8")) as Partial<WaylandSourcesJson>
  for (const name of UPSTREAM_NAMES) {
    assert.ok(sources[name], `Packaged Wayland SDK sources.json is missing the ${name} pin`)
  }
  return sources as WaylandSourcesJson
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

function resolveOfflineTarball(archiveDir: string, label: string, pin: UpstreamPin): string {
  assert.ok(
    archiveDir.trim().length > 0,
    `Strict offline mode: WAFFLE_UPSTREAM_ARCHIVE_DIR must be a non-empty directory path for ${label}`,
  )
  const candidates = [
    join(archiveDir, `${pin.sha256}.tar.gz`),
    join(archiveDir, cachedUpstreamArchiveFilename(pin.sha256)),
  ]
  const offlinePath = candidates.find((candidate) => existsSync(candidate))
  assert.ok(
    offlinePath,
    `Strict offline mode (WAFFLE_UPSTREAM_ARCHIVE_DIR=${archiveDir}): missing pinned ${label} archive (${pin.sha256})`,
  )
  assert.equal(sha256File(offlinePath), pin.sha256, `${label} offline archive checksum mismatch`)
  return offlinePath
}

async function downloadVerifiedTarball(label: string, pin: UpstreamPin): Promise<string> {
  mkdirSync(archiveCacheDir, { recursive: true })
  const cachedPath = join(archiveCacheDir, cachedUpstreamArchiveFilename(pin.sha256))
  if (existsSync(cachedPath) && sha256File(cachedPath) === pin.sha256) {
    return cachedPath
  }
  const response = await releaseDownload(pin.url, { expectedSha256: pin.sha256 })
  assert.ok(response.ok, `Failed to download ${pin.url}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(sha256Hex(bytes), pin.sha256, `${label} downloaded archive checksum mismatch`)

  const tempDir = mkdtempSync(join(archiveCacheDir, `.${label}-`))
  try {
    const tempFile = join(tempDir, basename(cachedPath))
    writeFileSync(tempFile, bytes)
    renameSync(tempFile, cachedPath)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
  return cachedPath
}

/** Fails before any download, installer, or compile when a pinned input is missing or corrupt. */
export function verifyOfflineWaylandSdkPreflight(
  archiveDir: string,
  targets: readonly WasiTarget[],
  sources = readWaylandSourcesJson(),
): void {
  for (const name of UPSTREAM_NAMES) {
    resolveOfflineTarball(archiveDir, name, sources[name])
  }
  for (const target of targets) {
    resolveOfflineSysrootEnv({ target, cpp: false })
  }
}

async function resolveUpstreamTarballs(
  sources: WaylandSourcesJson,
): Promise<Readonly<Record<UpstreamName, string>>> {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  const resolveOne = (name: UpstreamName): Promise<string> =>
    archiveDir === undefined
      ? downloadVerifiedTarball(name, sources[name])
      : Promise.resolve(resolveOfflineTarball(archiveDir, name, sources[name]))
  const paths = await Promise.all(UPSTREAM_NAMES.map(resolveOne))
  return Object.fromEntries(UPSTREAM_NAMES.map((name, index) => [name, paths[index]])) as Record<
    UpstreamName,
    string
  >
}

function extractTarball(archivePath: string, destDir: string): void {
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })
  execFileSync("tar", ["-xzf", archivePath, "--strip-components=1", "-C", destDir])
}

function readMesonVersion(dirPath: string): string {
  const meson = readFileSync(join(dirPath, "meson.build"), "utf8")
  const match = meson.match(/^\s*version:\s*'(\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?)'/m)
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

function stageXkbHeaders(xkbDir: string): void {
  const destDir = join(waylandIncludeDir, "xkbcommon")
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })
  const srcDir = join(xkbDir, "include/xkbcommon")
  for (const name of readdirSync(srcDir)) {
    if (!name.endsWith(".h")) continue
    copyFileSync(join(srcDir, name), join(destDir, name))
  }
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
      waylandScannerPath,
    ].concat(expatFlags),
    { stdio: "inherit" },
  )
  return waylandScannerPath
}

export function verifyZeroAtomicInstructions(llvmObjdump: string, archivePath: string): void {
  const disasm = execFileSync(llvmObjdump, ["-d", archivePath], {
    encoding: "utf8",
    maxBuffer: OBJDUMP_MAX_BUFFER_BYTES,
  })
  const match = disasm.match(ATOMIC_INSTRUCTION_PATTERN)
  assert.equal(
    match,
    null,
    `Single-threaded wasm32-wasip1 archive ${archivePath} must contain ZERO atomic instructions, found: ${match?.[0]}`,
  )
}

function isStampCurrent(dir: string, key: string): boolean {
  const stampPath = join(dir, STAMP_FILE)
  return existsSync(stampPath) && readFileSync(stampPath, "utf8").trim() === key
}

interface ArchiveSpec {
  readonly name: string
  readonly sources: readonly string[]
  readonly flags: readonly string[]
}

interface TargetArchiveContext {
  readonly target: WasiTarget
  readonly sources: WaylandSourcesJson
  readonly waylandDir: string
  readonly xkbDir: string
  readonly runInstaller: SysrootInstaller | undefined
}

function targetArchiveSpecs(ctx: TargetArchiveContext): readonly ArchiveSpec[] {
  const { waylandDir, xkbDir } = ctx
  const waylandFlags = [
    `-I${join(waylandSdkInputsDir, "ffi")}`,
    `-I${join(waylandSdkInputsDir, "build-include")}`,
  ]
  return [
    { name: "ffi", sources: [join(waylandSdkInputsDir, "ffi/ffi.c")], flags: waylandFlags },
    {
      name: "wayland-client",
      sources: WAYLAND_CLIENT_SRCS.map((file) => join(waylandDir, "src", file)).concat(
        join(waylandBuildDir, "wayland-protocol.c"),
      ),
      flags: waylandFlags,
    },
    {
      name: "wayland-cursor",
      sources: WAYLAND_CURSOR_SRCS.map((file) => join(waylandDir, "cursor", file)),
      flags: waylandFlags.concat(`-I${join(waylandDir, "src")}`),
    },
    {
      name: "xkbcommon",
      sources: collectXkbSources(xkbDir),
      flags: [
        "-std=c11",
        `-I${join(waylandSdkInputsDir, "xkbcommon")}`,
        `-I${xkbDir}`,
        `-I${join(xkbDir, "src")}`,
      ],
    },
  ]
}

function writePkgConfigFiles(libs: WaylandSdkTargetLibs, versions: WaylandVersions): void {
  mkdirSync(libs.pkgConfigDir, { recursive: true })
  const prelude = [`includedir=${waylandIncludeDir}`, `libdir=${libs.libDir}`]
  const files: Readonly<Record<string, readonly string[]>> = {
    "wayland-client.pc": [
      "Name: Wayland Client",
      "Description: Waffle static Wayland client library",
      `Version: ${versions.wayland}`,
      "Cflags: -I${includedir}",
      "Libs: -L${libdir} -lwayland-client -lffi",
    ],
    "wayland-cursor.pc": [
      "Name: Wayland Cursor",
      "Description: Waffle static Wayland cursor library",
      `Version: ${versions.wayland}`,
      "Requires: wayland-client",
      "Cflags: -I${includedir}",
      "Libs: -L${libdir} -lwayland-cursor",
    ],
    "xkbcommon.pc": [
      "Name: xkbcommon",
      "Description: Waffle static libxkbcommon library",
      `Version: ${versions.xkbcommon}`,
      "Cflags: -I${includedir}",
      "Libs: -L${libdir} -lxkbcommon",
    ],
    // What a project generates its protocol code with: the host scanner and the protocol files.
    "wayland-scanner.pc": [
      `wayland_scanner=${waylandScannerPath}`,
      "Name: Wayland Scanner",
      "Description: Wayland protocol code generator for the build host",
      `Version: ${versions.wayland}`,
    ],
    "wayland-protocols.pc": [
      `pkgdatadir=${waylandProtocolsDir}`,
      "Name: Wayland Protocols",
      "Description: Wayland protocol files",
      `Version: ${versions.protocols}`,
    ],
  }
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(libs.pkgConfigDir, name), prelude.concat(body, "").join("\n"))
  }
}

/**
 * License texts of libwayland, libxkbcommon and the runtime's libffi, and the notices in their
 * sources and in the headers every target shares.
 */
function installWaylandNotices(outDir: string, sources: readonly string[]): void {
  const headers = NOTICE_HEADER_DIRS.flatMap((dir) =>
    listFilesRecursive(join(waylandBuildDir, dir)).filter((path) => path.endsWith(".h")),
  )
  const protocols = [CORE_PROTOCOL_XML, XDG_SHELL_XML].map((path) => join(waylandBuildDir, path))
  installLibraryNotices(
    outDir,
    WAYLAND_NOTICES_LIBRARY,
    [licenseFileSection("@waffle-os/runtime", runtimeLicenseFile)].concat(
      builtLibraryNotices({
        name: WAYLAND_NOTICES_LIBRARY,
        packageRoot,
        upstreams: Object.entries(lockManifest.waylandUpstreams).map(([name, upstream]) => ({
          name,
          directory: name,
          ...upstream,
        })),
        sourceDir: waylandBuildDir,
        buildDir: waylandBuildDir,
        includeDir: waylandIncludeDir,
        compiled: sources.concat(headers),
        inputs: protocols,
      }),
    ),
  )
}

interface WaylandVersions {
  readonly wayland: string
  readonly protocols: string
  readonly xkbcommon: string
}

function buildArchivesForTarget(
  ctx: TargetArchiveContext,
  versions: WaylandVersions,
): WaylandSdkTargetLibs {
  const { target } = ctx
  const { cfg, env } = ensureWasiSysrootConfig({
    target,
    cpp: false,
    runInstaller: ctx.runInstaller,
  })
  const outDir = join(waylandBuildDir, target)
  const targetFlags = [`--target=${cfg.target}`, `--sysroot=${cfg.sysroot}`]
  const baseFlags = cfg.cFlags.concat(
    targetFlags,
    "-O2",
    "-D_WASI_EMULATED_MMAN",
    "-ffunction-sections",
    "-fdata-sections",
    `-I${waylandIncludeDir}`,
    CHECKOUT_PATH_MAP,
  )
  const specs = targetArchiveSpecs(ctx)
  const inputKey = sha256Hex(
    JSON.stringify({
      target,
      sdk: cfg.sdk,
      sysroot: cfg.sysroot,
      wasiLibcPinHash: sha256File(wasiLibcPinFile),
      upstreams: Object.fromEntries(UPSTREAM_NAMES.map((name) => [name, ctx.sources[name].sha256])),
      runtimeInputs: hashTree(waylandSdkInputsDir),
      buildScript: sha256File(import.meta.filename),
      licenses: lockManifest.waylandUpstreams,
      runtimeLicense: sha256File(runtimeLicenseFile),
      noticeTool: noticeToolDigest(),
      baseFlags,
      archives: specs.map((spec) => ({
        name: spec.name,
        flags: spec.flags,
        sources: spec.sources.map((src) => relative(waylandBuildDir, src)),
      })),
    }),
  )
  const archivePath = (name: string): string => join(outDir, `lib${name}.a`)
  const libs: WaylandSdkTargetLibs = {
    target,
    libDir: outDir,
    pkgConfigDir: join(outDir, "pkgconfig"),
    inputKey,
    waylandClientLib: archivePath("wayland-client"),
    waylandCursorLib: archivePath("wayland-cursor"),
    xkbcommonLib: archivePath("xkbcommon"),
    ffiLib: archivePath("ffi"),
  }
  const isCurrent =
    isStampCurrent(outDir, inputKey) &&
    specs.every((spec) => existsSync(archivePath(spec.name))) &&
    existsSync(libraryNoticesPath(outDir, WAYLAND_NOTICES_LIBRARY))
  if (isCurrent) {
    writePkgConfigFiles(libs, versions)
    return libs
  }

  rmSync(outDir, { recursive: true, force: true })
  const objDir = join(outDir, "obj")
  mkdirSync(objDir, { recursive: true })
  const llvmAr = join(cfg.sdk, "bin/llvm-ar")
  const llvmObjdump = join(cfg.sdk, "bin/llvm-objdump")
  for (const spec of specs) {
    const objects = spec.sources.map((sourcePath) => {
      const objName = `${spec.name}-${basename(dirname(sourcePath))}-${basename(sourcePath, ".c")}.o`
      const objPath = join(objDir, objName)
      execFileSync(cfg.linker, baseFlags.concat(spec.flags, "-c", sourcePath, "-o", objPath), {
        env,
        stdio: "inherit",
      })
      return objPath
    })
    const libPath = archivePath(spec.name)
    execFileSync(llvmAr, ["rcs", libPath].concat(objects), { env, stdio: "inherit" })
    if (target === wasiTarget) verifyZeroAtomicInstructions(llvmObjdump, libPath)
  }
  rmSync(objDir, { recursive: true, force: true })
  writePkgConfigFiles(libs, versions)
  installWaylandNotices(
    outDir,
    specs.flatMap((spec) => spec.sources),
  )
  writeFileSync(join(outDir, STAMP_FILE), `${inputKey}\n`)
  return libs
}

/**
 * Builds the shared Waffle Wayland client SDK: `wayland-scanner`, client protocol headers and
 * code, and per-target static `libwayland-client.a`, `libwayland-cursor.a`, `libxkbcommon.a`,
 * and `libffi.a` with pkg-config files. Every Wayland consumer links this one copy.
 */
export async function buildWaylandSdk(
  targets: readonly WasiTarget[] = ALL_WASI_TARGETS,
  options: BuildWaylandSdkOptions = {},
): Promise<PreparedWaylandSdk> {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    verifyOfflineWaylandSdkPreflight(archiveDir, targets, options.preflightSources)
  }
  mkdirSync(waylandIncludeDir, { recursive: true })
  const sources = readWaylandSourcesJson()
  const protocolXml = resolveVerifiedProtocolXml()
  const tarballs = await resolveUpstreamTarballs(sources)

  const waylandDir = join(waylandBuildDir, "wayland")
  const xkbDir = join(waylandBuildDir, "libxkbcommon")
  extractTarball(tarballs[UPSTREAM.wayland], waylandDir)
  extractTarball(tarballs[UPSTREAM.waylandProtocols], waylandProtocolsDir)
  extractTarball(tarballs[UPSTREAM.libxkbcommon], xkbDir)

  copyFileSync(join(waylandSdkInputsDir, "build-include/config.h"), join(waylandDir, "config.h"))
  for (const relPath of WAYLAND_PUBLIC_HEADERS) {
    copyFileSync(join(waylandDir, relPath), join(waylandIncludeDir, basename(relPath)))
  }
  stageXkbHeaders(xkbDir)

  const versions: WaylandVersions = {
    wayland: readMesonVersion(waylandDir),
    protocols: readMesonVersion(waylandProtocolsDir),
    xkbcommon: readMesonVersion(xkbDir),
  }
  const scannerBin = buildWaylandScanner(waylandDir, versions.wayland)

  const coreXml = join(waylandBuildDir, CORE_PROTOCOL_XML)
  const xdgXml = join(waylandBuildDir, XDG_SHELL_XML)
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

  const builtTargets = Object.fromEntries(
    targets.map((target) => [
      target,
      buildArchivesForTarget(
        { target, sources, waylandDir, xkbDir, runInstaller: options.runInstaller },
        versions,
      ),
    ]),
  ) as Partial<Record<WasiTarget, WaylandSdkTargetLibs>>

  return {
    includeDir: waylandIncludeDir,
    waylandScanner: scannerBin,
    waylandVersion: versions.wayland,
    xkbcommonVersion: versions.xkbcommon,
    waffleWebgpuProtocolC,
    xdgShellProtocolC,
    targets: builtTargets,
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  await buildWaylandSdk()
}
