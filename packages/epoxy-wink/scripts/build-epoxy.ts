import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { WASI_THREADS_TARGET, type WasiTarget } from "@waffle-os/runtime/tooling"
import { cPathMap } from "../../../tools/offline/build-paths.ts"
import {
  cachedUpstreamArchiveFilename,
  GPU_STACK_ARCHIVE_SOURCE,
  upstreamArchiveCacheDir,
} from "../../../tools/offline/upstream-archives.ts"
import {
  builtLibraryNotices,
  installLibraryNotices,
  licenseFileSection,
  noticeToolDigest,
} from "../../../tools/notices/installed-notices.ts"
import { SPDX_COMPONENT_ROLE } from "../../../tools/program-license-closure.ts"
import { evaluateSpdxExpression, LICENSE_POLICY } from "../../../tools/program-spdx.ts"
import { buildWink, verifyOfflineWinkPreflight } from "../../wink/scripts/build-wink.ts"
import {
  applyPatchFile,
  ensureCppWasiConfig,
  extractTarballIntoDir,
  fileByteSize,
  isStampCurrent,
  resolveOfflineArchive,
  sha256Bytes,
  sha256File,
  sha256String,
  verifyArchiveNoEmscriptenSymbols,
  wasiLibcPinFile,
  writeStamp,
  type SysrootInstaller,
} from "../../wink/scripts/common.ts"
import lockManifest from "../sources.lock.json" with { type: "json" }

/* Blender links wasm32-wasip1-threads; that is the one target this package serves. */
export const EPOXY_TARGETS: readonly WasiTarget[] = [WASI_THREADS_TARGET]
export const EPOXY_UPSTREAM = lockManifest.upstreams.libepoxy
export const EPOXY_ARCHIVE_LABEL = "libepoxy"
export const packageRoot = resolve(import.meta.dirname, "..")
export const repoRoot = resolve(packageRoot, "../..")
export const buildRoot = join(packageRoot, ".build")
export const EPOXY_CLOSURE_FILE = "epoxy-wink.spdx.json"
export const EPOXY_CLOSURE_SCHEMA = "waffle-library-spdx/1"
/* Paths inside an installed prefix. */
export const EPOXY_LIBRARY_PATH = "lib/libepoxy.a"
const PACKAGE_LICENSE_FILE = "LICENSE"

/* The only symbols libepoxy.a may leave for the linker besides wasi-libc's. */
const WINK_RESOLVER_SYMBOL = "wink_get_proc_address"
const FORBIDDEN_LOADER_UNDEFS =
  /^(?:dlopen|dlsym|dlclose|dlerror|egl[A-Z]\w*|glX[A-Z]\w*|wgl[A-Z]\w*|gl[A-Z]\w*)$/
const NM_MAX_BUFFER_BYTES = 64 * 1024 * 1024
const PATH_HELPER = join(repoRoot, "tools/offline/build-paths.ts")
const ARCHIVE_CACHE_DIR = upstreamArchiveCacheDir(repoRoot, GPU_STACK_ARCHIVE_SOURCE)
const GENERATED_GL_SOURCE = "gl_generated_dispatch.c"
const GENERATED_GL_HEADER = "gl_generated.h"
const PUBLIC_HEADERS = ["common.h", "gl.h"] as const
const LIBRARY_SOURCES = ["src/dispatch_common.c"] as const
const GENERATOR = "src/gen_dispatch.py"
const GL_REGISTRY = "registry/gl.xml"
const COMPILED_UPSTREAM_FILES = ["src/dispatch_common.c", "src/dispatch_common.h"] as const
/* What the dispatch code is generated from, so their notices apply too. */
const GENERATOR_INPUTS = [GENERATOR, GL_REGISTRY] as const
const PACKAGE_NAME = "epoxy-wink"
const PACKAGE_SPDX = "MIT"

/* Same flags libepoxy's meson build passes for a static GCC-style target. */
const EPOXY_CFLAGS = [
  "-std=gnu99",
  "-O2",
  "-fvisibility=hidden",
  "-ffunction-sections",
  "-fdata-sections",
  "-Wall",
  "-Werror",
  "-Wno-unused-function",
] as const

export interface BuiltEpoxyTarget {
  readonly target: WasiTarget
  readonly prefixDir: string
  readonly libEpoxyPath: string
  readonly includeDir: string
  readonly pkgConfigDir: string
  readonly closurePath: string
  readonly bytes: number
  readonly sha256: string
}

export interface BuiltEpoxy {
  readonly winkIncludeDir: string
  readonly targets: Readonly<Partial<Record<WasiTarget, BuiltEpoxyTarget>>>
}

export interface BuildEpoxyOptions {
  readonly runInstaller?: SysrootInstaller
}

function verifyArchiveBytes(path: string): boolean {
  const bytes = readFileSync(path)
  return (
    bytes.byteLength === EPOXY_UPSTREAM.archiveBytes &&
    sha256Bytes(bytes) === EPOXY_UPSTREAM.archiveSha256
  )
}

function downloadPinnedArchive(destPath: string): void {
  mkdirSync(dirname(destPath), { recursive: true })
  const partial = `${destPath}.${process.pid}.tmp`
  try {
    execFileSync(
      "curl",
      [
        "--fail",
        "--location",
        "--retry",
        "3",
        "--silent",
        "--show-error",
        "-o",
        partial,
        EPOXY_UPSTREAM.archive,
      ],
      {
        stdio: "inherit",
      },
    )
    assert.ok(
      verifyArchiveBytes(partial),
      `Downloaded ${EPOXY_UPSTREAM.archive} does not match the pinned sha256/bytes`,
    )
    renameSync(partial, destPath)
  } finally {
    rmSync(partial, { force: true })
  }
}

/* The pinned upstream tarball: from WAFFLE_UPSTREAM_ARCHIVE_DIR (strict offline) or the local download cache. */
export function resolveEpoxyArchive(): string {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    return resolveOfflineArchive(archiveDir, EPOXY_ARCHIVE_LABEL, EPOXY_UPSTREAM.archiveSha256)
  }
  const cached = join(
    ARCHIVE_CACHE_DIR,
    cachedUpstreamArchiveFilename(EPOXY_UPSTREAM.archiveSha256),
  )
  if (existsSync(cached) && verifyArchiveBytes(cached)) return cached
  rmSync(cached, { force: true })
  downloadPinnedArchive(cached)
  return cached
}

function stagePatchedEpoxyTree(outRoot: string): string {
  const srcDir = join(outRoot, "src", `libepoxy-${EPOXY_UPSTREAM.tag}`)
  rmSync(srcDir, { recursive: true, force: true })
  extractTarballIntoDir(resolveEpoxyArchive(), srcDir)
  for (const relPatch of EPOXY_UPSTREAM.patches) {
    applyPatchFile(srcDir, join(packageRoot, relPatch))
  }
  return srcDir
}

function hostPython(): string {
  return process.env.WAFFLE_HOST_PYTHON ?? "python3"
}

/* Upstream's own generator, run exactly as src/meson.build and include/epoxy/meson.build run it. */
function generateDispatch(srcDir: string, genDir: string): void {
  const generator = join(srcDir, GENERATOR)
  const registry = join(srcDir, GL_REGISTRY)
  const headerDir = join(genDir, "include/epoxy")
  mkdirSync(headerDir, { recursive: true })
  execFileSync(
    hostPython(),
    [generator, "--source", "--no-header", `--outputdir=${genDir}`, registry],
    {
      stdio: "inherit",
    },
  )
  execFileSync(
    hostPython(),
    [generator, "--header", "--no-source", `--outputdir=${headerDir}`, registry],
    {
      stdio: "inherit",
    },
  )
}

/* The config.h meson would write for this configuration (no GLX, EGL or X11; ELF-style visibility). */
function writeConfigHeader(genDir: string): void {
  const version = EPOXY_UPSTREAM.tag
  const lines = [
    `#define PACKAGE_NAME "libepoxy"`,
    `#define PACKAGE_VERSION "${version}"`,
    `#define PACKAGE_STRING "libepoxy-${version}"`,
    "#define HAVE_KHRPLATFORM_H 0",
    "#define ENABLE_GLX 0",
    "#define ENABLE_EGL 0",
    "#define ENABLE_X11 0",
    `#define EPOXY_PUBLIC __attribute__((visibility("default"))) extern`,
  ]
  writeFileSync(join(genDir, "config.h"), `${lines.join("\n")}\n`)
}

function writePkgConfig(pkgConfigDir: string): void {
  const lines = [
    "prefix=${pcfiledir}/../..",
    "includedir=${prefix}/include",
    "libdir=${prefix}/lib",
    "epoxy_has_glx=0",
    "epoxy_has_egl=0",
    "epoxy_has_wgl=0",
    "",
    "Name: epoxy",
    "Description: GL dispatch library routed to Wink's wink_get_proc_address",
    `Version: ${EPOXY_UPSTREAM.tag}`,
    "Libs: -L${libdir} -lepoxy",
    "Cflags: -I${includedir}",
  ]
  mkdirSync(pkgConfigDir, { recursive: true })
  writeFileSync(join(pkgConfigDir, "epoxy.pc"), `${lines.join("\n")}\n`)
}

function listUndefinedSymbols(sdkPath: string, archivePath: string): string[] {
  const out = execFileSync(
    join(sdkPath, "bin/llvm-nm"),
    ["-u", "--format=just-symbols", archivePath],
    {
      encoding: "utf8",
      maxBuffer: NM_MAX_BUFFER_BYTES,
    },
  )
  return Array.from(
    new Set(
      out
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.endsWith(":")),
    ),
  ).toSorted()
}

/* libepoxy.a resolves GL only through Wink: no loader, EGL, GLX, WGL or direct gl* references. */
export function verifyEpoxyArchiveHygiene(
  sdkPath: string,
  archivePath: string,
  label: string,
): void {
  verifyArchiveNoEmscriptenSymbols(sdkPath, archivePath, label)
  const undefs = listUndefinedSymbols(sdkPath, archivePath)
  const forbidden = undefs.filter((symbol) => FORBIDDEN_LOADER_UNDEFS.test(symbol))
  assert.deepEqual(
    forbidden,
    [],
    `${label} must not reference loader, EGL, GLX, WGL or gl* symbols`,
  )
  assert.ok(
    undefs.includes(WINK_RESOLVER_SYMBOL),
    `${label} must resolve GL through ${WINK_RESOLVER_SYMBOL}`,
  )
}

interface LicenseTextEntry {
  readonly path: string
  readonly sha256: string
}

/* The package's and upstream's license texts, then the notice comments of every compiled file
 * and installed header. */
function installEpoxyNotices(srcDir: string, genDir: string, prefixDir: string): void {
  const compiled = COMPILED_UPSTREAM_FILES.map((relPath) => join(srcDir, relPath)).concat(
    join(genDir, GENERATED_GL_SOURCE),
  )
  const packageTexts = [PACKAGE_LICENSE_FILE].concat(EPOXY_UPSTREAM.packageLicenseTexts)
  installLibraryNotices(
    prefixDir,
    PACKAGE_NAME,
    packageTexts
      .map((relPath) => licenseFileSection(PACKAGE_NAME, join(packageRoot, relPath)))
      .concat(
        builtLibraryNotices({
          name: "libepoxy",
          packageRoot,
          upstreams: [{ name: "libepoxy", ...EPOXY_UPSTREAM }],
          sourceDir: srcDir,
          buildDir: genDir,
          includeDir: join(prefixDir, "include"),
          compiled,
          inputs: GENERATOR_INPUTS.map((relPath) => join(srcDir, relPath)),
        }),
      ),
  )
}

/* SPDX record for libepoxy.a: the package's own patch (MIT) plus upstream libepoxy (MIT) and its
 * generated dispatch, which derives from the Apache-2.0 Khronos registry. */
export function writeEpoxyClosure(
  srcDir: string,
  genDir: string,
  prefixDir: string,
  libPath: string,
): string {
  const upstreamSpdx = evaluateSpdxExpression(
    EPOXY_UPSTREAM.license,
    LICENSE_POLICY.PERMISSIVE,
    "libepoxy",
  )
  const packageSpdx = evaluateSpdxExpression(PACKAGE_SPDX, LICENSE_POLICY.PERMISSIVE, PACKAGE_NAME)
  const licenseDir = join(prefixDir, "share/licenses", PACKAGE_NAME)
  rmSync(licenseDir, { recursive: true, force: true })
  installEpoxyNotices(srcDir, genDir, prefixDir)
  const upstreamTexts: LicenseTextEntry[] = EPOXY_UPSTREAM.licenseTexts.map(({ path, sha256 }) => ({
    path: `libepoxy/${path}`,
    sha256,
  }))
  const packageTexts = [PACKAGE_LICENSE_FILE]
    .concat(EPOXY_UPSTREAM.packageLicenseTexts)
    .map((relPath) => ({
      path: `packages/${PACKAGE_NAME}/${relPath}`,
      sha256: sha256File(join(packageRoot, relPath)),
    }))
  const libBytes = readFileSync(libPath)
  const closure = {
    schema: EPOXY_CLOSURE_SCHEMA,
    policy: LICENSE_POLICY.PERMISSIVE,
    artifact: {
      path: EPOXY_LIBRARY_PATH,
      bytes: libBytes.byteLength,
      sha256: sha256Bytes(libBytes),
    },
    components: [
      {
        name: PACKAGE_NAME,
        role: SPDX_COMPONENT_ROLE.PACKAGE,
        declaredSpdx: PACKAGE_SPDX,
        effectiveSpdx: packageSpdx.effectiveSpdx,
        category: packageSpdx.category,
        patches: EPOXY_UPSTREAM.patches.map((relPath) => ({
          path: relPath,
          sha256: sha256File(join(packageRoot, relPath)),
        })),
        licenseTexts: packageTexts.slice(0, 1),
      },
      {
        name: "libepoxy",
        version: EPOXY_UPSTREAM.tag,
        role: SPDX_COMPONENT_ROLE.UPSTREAM,
        source: EPOXY_UPSTREAM.archive,
        sourceSha256: EPOXY_UPSTREAM.archiveSha256,
        declaredSpdx: EPOXY_UPSTREAM.license,
        selectedBranches: upstreamSpdx.selectedBranches,
        effectiveSpdx: upstreamSpdx.effectiveSpdx,
        category: upstreamSpdx.category,
        licenseTexts: upstreamTexts.concat(packageTexts.slice(1)),
      },
    ],
  }
  const closurePath = join(licenseDir, EPOXY_CLOSURE_FILE)
  writeFileSync(closurePath, `${JSON.stringify(closure, null, 2)}\n`)
  return closurePath
}

function pythonVersion(): string {
  return execFileSync(hostPython(), ["--version"], { encoding: "utf8" }).trim()
}

function computeEpoxyBuildKey(
  target: WasiTarget,
  sdkPath: string,
  sysrootPath: string,
  winkIncludeDir: string,
): string {
  return sha256String(
    JSON.stringify({
      upstream: EPOXY_UPSTREAM,
      patches: EPOXY_UPSTREAM.patches.map((relPath) => sha256File(join(packageRoot, relPath))),
      packageLicenses: [PACKAGE_LICENSE_FILE]
        .concat(EPOXY_UPSTREAM.packageLicenseTexts)
        .map((relPath) => sha256File(join(packageRoot, relPath))),
      script: sha256File(import.meta.filename),
      pathHelper: sha256File(PATH_HELPER),
      noticeTool: noticeToolDigest(),
      target,
      sdkPath,
      sysrootPath,
      wasiLibcPinHash: sha256File(wasiLibcPinFile),
      winkHeader: sha256File(join(winkIncludeDir, "wink.h")),
      python: pythonVersion(),
    }),
  )
}

function compileEpoxyObjects(
  target: WasiTarget,
  srcDir: string,
  genDir: string,
  objDir: string,
  winkIncludeDir: string,
): string[] {
  const { cfg, env } = ensureCppWasiConfig(target)
  const cFlags = cfg.cFlags.concat(
    [`--target=${cfg.target}`, `--sysroot=${cfg.sysroot}`],
    EPOXY_CFLAGS,
    [cPathMap(srcDir, "libepoxy"), cPathMap(genDir, "libepoxy/generated")],
    [
      genDir,
      join(genDir, "include"),
      join(srcDir, "include"),
      join(srcDir, "src"),
      winkIncludeDir,
    ].map((dir) => `-I${dir}`),
  )
  const sources = LIBRARY_SOURCES.map((relPath) => join(srcDir, relPath)).concat(
    join(genDir, GENERATED_GL_SOURCE),
  )
  mkdirSync(objDir, { recursive: true })
  return sources.map((source) => {
    const objPath = join(objDir, `${source.split("/").pop()!.replace(/\.c$/, "")}.o`)
    execFileSync(cfg.linker, cFlags.concat("-c", source, "-o", objPath), { env, stdio: "inherit" })
    return objPath
  })
}

function installEpoxyHeaders(srcDir: string, genDir: string, includeDir: string): void {
  const epoxyDir = join(includeDir, "epoxy")
  mkdirSync(epoxyDir, { recursive: true })
  for (const header of PUBLIC_HEADERS) {
    copyFileSync(join(srcDir, "include/epoxy", header), join(epoxyDir, header))
  }
  copyFileSync(
    join(genDir, "include/epoxy", GENERATED_GL_HEADER),
    join(epoxyDir, GENERATED_GL_HEADER),
  )
}

/* libepoxy.a, headers, epoxy.pc and the SPDX record for one target, against an already-built Wink. */
export function buildEpoxyLibrary(
  target: WasiTarget,
  winkIncludeDir: string,
  outRoot: string = buildRoot,
): BuiltEpoxyTarget {
  const { cfg, env } = ensureCppWasiConfig(target)
  const prefixDir = join(outRoot, "epoxy", target)
  const libEpoxyPath = join(prefixDir, EPOXY_LIBRARY_PATH)
  const includeDir = join(prefixDir, "include")
  const pkgConfigDir = join(prefixDir, "lib/pkgconfig")
  const closurePath = join(prefixDir, "share/licenses", PACKAGE_NAME, EPOXY_CLOSURE_FILE)
  const built = (): BuiltEpoxyTarget => ({
    target,
    prefixDir,
    libEpoxyPath,
    includeDir,
    pkgConfigDir,
    closurePath,
    bytes: fileByteSize(libEpoxyPath),
    sha256: sha256File(libEpoxyPath),
  })
  const buildKey = computeEpoxyBuildKey(target, cfg.sdk, cfg.sysroot, winkIncludeDir)
  if (isStampCurrent(prefixDir, buildKey) && existsSync(libEpoxyPath) && existsSync(closurePath)) {
    return built()
  }

  rmSync(prefixDir, { recursive: true, force: true })
  const srcDir = stagePatchedEpoxyTree(outRoot)
  const genDir = join(outRoot, `generated-${target}`)
  rmSync(genDir, { recursive: true, force: true })
  generateDispatch(srcDir, genDir)
  writeConfigHeader(genDir)
  const objects = compileEpoxyObjects(
    target,
    srcDir,
    genDir,
    join(outRoot, `obj-${target}`),
    winkIncludeDir,
  )

  mkdirSync(dirname(libEpoxyPath), { recursive: true })
  execFileSync(join(cfg.sdk, "bin/llvm-ar"), ["rcsD", libEpoxyPath].concat(objects), {
    env,
    stdio: "inherit",
  })
  verifyEpoxyArchiveHygiene(cfg.sdk, libEpoxyPath, `libepoxy.a (${target})`)
  installEpoxyHeaders(srcDir, genDir, includeDir)
  writePkgConfig(pkgConfigDir)
  writeEpoxyClosure(srcDir, genDir, prefixDir, libEpoxyPath)
  writeStamp(prefixDir, buildKey)
  return built()
}

export function buildEpoxy(
  targets: readonly WasiTarget[] = EPOXY_TARGETS,
  options: BuildEpoxyOptions = {},
): BuiltEpoxy {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  const primaryTarget = targets[0] ?? WASI_THREADS_TARGET
  if (archiveDir !== undefined) {
    resolveOfflineArchive(archiveDir, EPOXY_ARCHIVE_LABEL, EPOXY_UPSTREAM.archiveSha256)
    verifyOfflineWinkPreflight(archiveDir, primaryTarget)
  }
  const { env } = ensureCppWasiConfig(primaryTarget, options.runInstaller)
  if (!process.env.WASI_SDK_PATH && env.WASI_SDK_PATH) {
    process.env.WASI_SDK_PATH = env.WASI_SDK_PATH
  }
  const wink = buildWink(primaryTarget, { runInstaller: options.runInstaller })
  const built: Partial<Record<WasiTarget, BuiltEpoxyTarget>> = {}
  for (const target of targets) {
    built[target] = buildEpoxyLibrary(target, wink.includeDir)
  }
  return { winkIncludeDir: wink.includeDir, targets: built }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const result = buildEpoxy()
  console.log(
    JSON.stringify(
      {
        status: "ok",
        targets: Object.fromEntries(
          Object.entries(result.targets).map(([target, info]) => [
            target,
            { libEpoxyPath: info?.libEpoxyPath, bytes: info?.bytes, sha256: info?.sha256 },
          ]),
        ),
      },
      null,
      2,
    ),
  )
}
