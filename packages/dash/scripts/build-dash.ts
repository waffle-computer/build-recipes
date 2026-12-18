import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  releaseDownload,
  runtimeBuildInputs,
  stageProgram,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
  type WasiBuildRecipe,
} from "@waffle-os/runtime/tooling"
import {
  findLinkedRoute,
  guestVerification,
  verifyLinkedInventoryArtifacts,
} from "../../../tools/linked-artifacts.ts"
import { familyUpstream, verifyCompiledNotices } from "../../../tools/notices/compiled-sources.ts"
import { DASH_PROGRAM_ID, FAMILY } from "../../../tools/release-schema.ts"
import { readPinnedUpstreamArchive } from "../../../tools/runtime-bootstrap.ts"
import { withPinnedWafflifyPreparation } from "../../../tools/wafflify-cli.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { emitDashNotices, emitSourceLockCopy } from "./notices.ts"

export const dashPackageRoot = resolve(import.meta.dirname, "..")
export const monorepoRoot = resolve(dashPackageRoot, "../..")
const sourceKey = createHash("sha256").update(JSON.stringify(lock)).digest("hex")
export const dashSourcesRoot = resolve(dashPackageRoot, ".sources", sourceKey)
export const dashUpstreamDir = resolve(dashSourcesRoot, "dash")
export const dashTargetDir = ".build/dash"
export const dashReleaseDir = resolve(monorepoRoot, dashTargetDir, wasiTarget, "release")
export const nativeDashBinary = resolve(dashPackageRoot, ".build/native/dash")

const DASH_MAX_MEMORY_BYTES = 268_435_456
const DASH_STACK_SIZE_BYTES = 8_388_608
const BUILD_PARALLELISM = "8"
const DEFAULT_TIMEOUT_SECONDS = 600
const DOWNLOAD_TIMEOUT_MS = 180_000
const MAX_EXEC_BUFFER_BYTES = 32 * 1024 * 1024
const RECEIPT_SCHEMA_VERSION = 2

const CLI_MODE = {
  PREPARE: "--prepare",
  NATIVE: "--native",
  RAW_ONLY: "--raw-only",
  OUT: "--out",
  SYSROOT: "--sysroot",
} as const

const WASI_EMULATED_COMPILE_FLAGS: readonly string[] = [
  "-D_WASI_EMULATED_SIGNAL",
  "-D_WASI_EMULATED_PROCESS_CLOCKS",
  "-D_WASI_EMULATED_GETPID",
  "-D_WASI_EMULATED_MMAN",
]

const WASI_EMULATED_LINK_FLAGS: readonly string[] = [
  `-Wl,--max-memory=${DASH_MAX_MEMORY_BYTES}`,
  `-Wl,-z,stack-size=${DASH_STACK_SIZE_BYTES}`,
  "-lwasi-emulated-signal",
  "-lwasi-emulated-process-clocks",
  "-lwasi-emulated-getpid",
  "-lwasi-emulated-mman",
]

export function dashLinkedRoute() {
  const route = findLinkedRoute(FAMILY.DASH, DASH_PROGRAM_ID, wasiTarget)
  assert.ok(route, "Missing linked route for dash/dash")
  return route
}

export const dashStartupRouteId = "dash-upstream-c"

export const dashWasiRecipe = {
  root: monorepoRoot,
  target: wasiTarget,
  waffle: runtimeBuildInputs().root,
} satisfies WasiBuildRecipe

export type CommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
  options?: { readonly env?: NodeJS.ProcessEnv; readonly timeoutSeconds?: number },
) => Buffer

export interface DashBuildConfig {
  readonly target: typeof wasiTarget
  readonly sdk: string
  readonly identity: string
  readonly sysroot: string
  readonly linker: string
  readonly processObject: string
  readonly forkObject: string
  readonly cFlags: readonly string[]
  readonly cLinkFlags: readonly string[]
}

export interface DashWasiBuildOptions {
  readonly recipe?: WasiBuildRecipe
  readonly config?: DashBuildConfig
  readonly skipSysrootPrepare?: boolean
  readonly releaseDir?: string
  readonly outputPath?: string
  readonly sourceDir?: string
  readonly prepare?: () => Promise<void>
  readonly execute?: CommandRunner
  readonly verify?: (wasmPath: string, sdk: string) => void
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function scratchBase(): string {
  return process.env.DASH_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir()
}

function executeBounded(
  command: string,
  args: readonly string[],
  cwd: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutSeconds?: number } = {},
): Buffer {
  const timeout = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS
  return execFileSync("timeout", ["--kill-after=2s", `${timeout}s`, command].concat(args), {
    cwd,
    env: options.env ?? { ...process.env, TMPDIR: scratchBase() },
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: MAX_EXEC_BUFFER_BYTES,
  })
}

export function dashSourceIdentity(): string {
  assert.equal(lock.patches.length, 0, "dash must carry zero upstream source patches")
  return createHash("sha256")
    .update(lock.upstream.dash.version)
    .update(lock.upstream.dash.archiveSha256)
    .digest("hex")
}

export async function downloadVerified(
  url: string,
  expectedBytes: number,
  expectedSha256: string,
  label: string,
): Promise<Uint8Array> {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    return readPinnedUpstreamArchive(archiveDir, {
      sha256: expectedSha256,
      bytes: expectedBytes,
      label,
    })
  }
  const response = await releaseDownload(url, { timeoutMs: DOWNLOAD_TIMEOUT_MS })
  assert.ok(response.ok, `${label} archive download failed: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(bytes.length, expectedBytes, `${label} archive size mismatch`)
  assert.equal(sha256Hex(bytes), expectedSha256, `${label} archive SHA-256 mismatch`)
  return bytes
}

function extractDashSourceNotice(sourceDir: string, sourcePath: string): string {
  const content = readFileSync(resolve(sourceDir, sourcePath), "utf8")
  if (sourcePath === "src/miscbltin.c") {
    const umaskStart = content.indexOf("/*\n * umask builtin")
    const umaskEnd = content.indexOf("*/", umaskStart) + 2
    const ulimitStart = content.indexOf("/*\n * ulimit builtin")
    const ulimitEnd = content.indexOf("*/", ulimitStart) + 2
    assert.ok(
      umaskStart > 0 && ulimitStart > umaskEnd,
      `Missing public-domain notices in ${sourcePath}`,
    )
    return `${content.slice(umaskStart, umaskEnd)}\n\n${content.slice(ulimitStart, ulimitEnd)}\n`
  }
  const codeStart = content.indexOf("#include")
  assert.ok(codeStart > 0, `Missing notice prelude in ${sourcePath}`)
  return `${content.slice(0, codeStart).trimEnd()}\n`
}

function checkExtractedLicenses(dashDir = dashUpstreamDir): void {
  const dash = lock.upstream.dash
  assert.equal(
    sha256Hex(readFileSync(resolve(dashDir, "COPYING"))),
    dash.licenseSha256,
    "dash COPYING checksum mismatch",
  )
  assert.equal(
    sha256Hex(readFileSync(resolve(dashPackageRoot, dash.licensePath))),
    dash.licenseSha256,
    "Tracked LICENSE.dash checksum mismatch",
  )
  assert.equal(
    sha256Hex(readFileSync(resolve(dashPackageRoot, dash.gpl2LicensePath))),
    dash.gpl2LicenseSha256,
    "Tracked LICENSE.GPL-2.0-or-later.txt checksum mismatch",
  )
  for (const notice of dash.sourceNotices) {
    const extracted = extractDashSourceNotice(dashDir, notice.sourcePath)
    const tracked = readFileSync(resolve(dashPackageRoot, notice.licensePath))
    assert.equal(
      tracked.toString("utf8"),
      extracted,
      `Tracked notice ${notice.licensePath} differs from extracted ${notice.sourcePath}`,
    )
    assert.equal(sha256Hex(tracked), notice.sha256, `Checksum mismatch for ${notice.licensePath}`)
  }
  verifyCompiledNotices(familyUpstream(FAMILY.DASH), {
    pin: dash.archiveSha256,
    root: dashDir,
  })
}

function verifyPublishedSources(sourcesRoot: string, identity: string): void {
  const receiptPath = resolve(sourcesRoot, ".waffle-source")
  const dashDir = resolve(sourcesRoot, "dash")
  assert.equal(readFileSync(receiptPath, "utf8"), identity, "dash source receipt mismatch")
  assert.ok(existsSync(dashDir), "Missing prepared dash source directory")
  checkExtractedLicenses(dashDir)
}

export async function prepareDashSources(): Promise<void> {
  const identity = dashSourceIdentity()
  const receiptPath = resolve(dashSourcesRoot, ".waffle-source")
  if (existsSync(receiptPath)) {
    verifyPublishedSources(dashSourcesRoot, identity)
    return
  }
  assert.ok(!existsSync(dashSourcesRoot), `Unverified source directory present: ${dashSourcesRoot}`)

  const dash = lock.upstream.dash
  const dashBytes = await downloadVerified(
    dash.archive,
    dash.archiveBytes,
    dash.archiveSha256,
    "dash",
  )

  const sourcesParent = dirname(dashSourcesRoot)
  mkdirSync(sourcesParent, { recursive: true })
  const stage = mkdtempSync(resolve(sourcesParent, ".stage-"))
  let published = false
  try {
    const tarball = resolve(stage, "dash.tar.gz")
    const dashStage = resolve(stage, "dash")
    writeFileSync(tarball, dashBytes)
    mkdirSync(dashStage)
    executeBounded(
      "tar",
      ["--no-same-owner", "-xzf", tarball, "--strip-components=1", "-C", dashStage],
      stage,
    )
    rmSync(tarball, { force: true })
    checkExtractedLicenses(dashStage)
    writeFileSync(resolve(stage, ".waffle-source"), identity)
    renameSync(stage, dashSourcesRoot)
    published = true
  } finally {
    if (!published) rmSync(stage, { recursive: true, force: true })
  }
}

export function formatDashWasiEnv(options: {
  readonly config: DashBuildConfig
  readonly buildDir: string
  readonly baseEnv?: NodeJS.ProcessEnv
}): NodeJS.ProcessEnv {
  const { config, buildDir } = options
  assert.ok(
    config.cFlags.includes("-D_WAFFLE_CONTINUATION_FORK"),
    "dash must compile with -D_WAFFLE_CONTINUATION_FORK",
  )
  assert.ok(
    config.cLinkFlags.some((flag) => flag.endsWith("waffle-process.o")),
    "dash must link waffle-process.o",
  )
  assert.ok(
    config.cLinkFlags.some((flag) => flag.endsWith("waffle-continuation-fork.o")),
    "dash must link waffle-continuation-fork.o",
  )
  const cFlags = ["-Oz", "-flto", `-ffile-prefix-map=${buildDir}=dash`]
    .concat(config.cFlags, WASI_EMULATED_COMPILE_FLAGS)
    .join(" ")
  const ldFlags = config.cLinkFlags.concat(WASI_EMULATED_LINK_FLAGS).join(" ")
  return {
    ...(options.baseEnv ?? process.env),
    TMPDIR: scratchBase(),
    CC: `${config.linker} --target=${wasiTarget} --sysroot=${config.sysroot}`,
    AR: resolve(config.sdk, "bin/llvm-ar"),
    RANLIB: resolve(config.sdk, "bin/llvm-ranlib"),
    CC_FOR_BUILD: "cc",
    CFLAGS: cFlags,
    LDFLAGS: ldFlags,
  }
}

function defaultVerifyWasiDash(wasmPath: string, sdk: string): void {
  verifyLinkedInventoryArtifacts([{ routeId: dashStartupRouteId, wasmPath }], { sdk })
}

export async function buildNativeOracle(): Promise<string> {
  await prepareDashSources()
  const base = scratchBase()
  mkdirSync(base, { recursive: true })
  const work = mkdtempSync(resolve(base, "waffle-dash-native-"))
  try {
    const dashWork = resolve(work, "dash")
    cpSync(dashUpstreamDir, dashWork, { recursive: true, preserveTimestamps: true })
    executeBounded("./configure", [], dashWork)
    executeBounded("make", [`-j${BUILD_PARALLELISM}`], dashWork)
    const built = resolve(dashWork, "src/dash")
    assert.ok(existsSync(built), `Native dash binary missing: ${built}`)
    mkdirSync(dirname(nativeDashBinary), { recursive: true })
    const stagedNative = `${nativeDashBinary}.tmp-${process.pid}`
    try {
      copyFileSync(built, stagedNative)
      renameSync(stagedNative, nativeDashBinary)
    } catch (error) {
      rmSync(stagedNative, { force: true })
      throw error
    }
    writeFileSync(
      `${nativeDashBinary}.json`,
      `${JSON.stringify(
        {
          dashVersion: lock.upstream.dash.version,
          archiveSha256: lock.upstream.dash.archiveSha256,
          executableSha256: sha256Hex(readFileSync(nativeDashBinary)),
          compiler: executeBounded("cc", ["--version"], work).toString("utf8").split("\n")[0],
        },
        null,
        2,
      )}\n`,
    )
    return nativeDashBinary
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export async function buildWasiDash(options: DashWasiBuildOptions = {}): Promise<{
  readonly guest: string
  readonly sdk: string
  readonly identity: string
  readonly sysroot: string
  readonly processObject: string
  readonly forkObject: string
  readonly linker: string
}> {
  const route = dashLinkedRoute()
  const recipe = options.recipe ?? dashWasiRecipe
  assert.equal(recipe.target ?? wasiTarget, route.target, "dash requires wasm32-wasip1 target")
  await (options.prepare ?? prepareDashSources)()
  const execute = options.execute ?? executeBounded
  const verify = options.verify ?? defaultVerifyWasiDash
  const dashSource = options.sourceDir ?? dashUpstreamDir
  const config: DashBuildConfig =
    options.config ??
    (wasiBuildConfiguration(recipe, {
      profile: true,
      forkProfile: route.forkProfile,
    }) as DashBuildConfig)
  if (!options.skipSysrootPrepare && !options.config) {
    const [sysrootCmd, sysrootArgs] = wasiSysrootCommand(recipe)
    execute(sysrootCmd, sysrootArgs, recipe.root)
  }

  const base = scratchBase()
  mkdirSync(base, { recursive: true })
  const work = mkdtempSync(resolve(base, "waffle-dash-wasi-"))
  try {
    const dashWork = resolve(work, "dash")
    cpSync(dashSource, dashWork, { recursive: true, preserveTimestamps: true })
    const env = formatDashWasiEnv({ config, buildDir: dashWork })
    execute("./configure", [`--host=${wasiTarget}`], dashWork, { env })
    execute("make", ["-C", "src", "builtins.def", "CFLAGS=-O2"], dashWork, { env })
    execute("make", ["-C", "src", "builtins.h"], dashWork, { env })
    execute("make", [`-j${BUILD_PARALLELISM}`], dashWork, { env })

    const built = resolve(dashWork, "src/dash")
    assert.ok(existsSync(built), `WASI dash binary missing: ${built}`)
    const guest = options.outputPath ?? resolve(options.releaseDir ?? dashReleaseDir, "dash.wasm")
    mkdirSync(dirname(guest), { recursive: true })
    copyFileSync(built, guest)
    verify(guest, config.sdk)
    return {
      guest,
      sdk: config.sdk,
      identity: config.identity,
      sysroot: config.sysroot,
      processObject: config.processObject,
      forkObject: config.forkObject,
      linker: config.linker,
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export async function stageDash(built: Awaited<ReturnType<typeof buildWasiDash>>) {
  const route = dashLinkedRoute()
  const distDir = resolve(dashPackageRoot, "dist")
  mkdirSync(distDir, { recursive: true })
  const destination = resolve(distDir, "dash.wasm")
  const derivation = await withPinnedWafflifyPreparation((prepare) =>
    stageProgram(
      built.guest,
      destination,
      {
        sdk: built.sdk,
        ...guestVerification(route),
      },
      undefined,
      {
        prepare,
        emitReferences: false,
        ...(process.env.WASM_OPT ? { optimizerExecutable: process.env.WASM_OPT } : {}),
      },
    ),
  )
  const raw = readFileSync(built.guest)
  const final = readFileSync(destination)
  const brotli = readFileSync(`${destination}.br`)
  const gzip = readFileSync(`${destination}.gz`)
  const receipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    dashVersion: lock.upstream.dash.version,
    dashArchiveSha256: lock.upstream.dash.archiveSha256,
    patches: lock.patches,
    libcRecipeIdentity: built.identity,
    libcSha256: sha256Hex(readFileSync(resolve(built.sysroot, "lib", wasiTarget, "libc.a"))),
    processObjectSha256: sha256Hex(readFileSync(built.processObject)),
    forkObjectSha256: sha256Hex(readFileSync(built.forkObject)),
    raw: { bytes: raw.length, sha256: sha256Hex(raw) },
    final: { bytes: final.length, sha256: sha256Hex(final) },
    brotli: { bytes: brotli.length, sha256: sha256Hex(brotli) },
    gzip: { bytes: gzip.length, sha256: sha256Hex(gzip) },
    operation: derivation.operation,
    transformer: derivation.transformer,
    compiler: executeBounded(built.linker, ["--version"], dashPackageRoot)
      .toString("utf8")
      .split("\n")[0],
  }
  writeFileSync(resolve(distDir, "dash.sizes.json"), `${JSON.stringify(receipt, null, 2)}\n`)
  emitDashNotices()
  emitSourceLockCopy()
  return receipt
}

function parseRawOnlyCliArgs(argv: readonly string[]): {
  readonly outputPath: string
  readonly sysroot?: string
} {
  let outputPath: string | undefined
  let sysroot: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === CLI_MODE.OUT) {
      outputPath = argv[++index]
      continue
    }
    if (arg === CLI_MODE.SYSROOT) {
      sysroot = argv[++index]
      continue
    }
    throw new Error(`Unknown --raw-only argument: ${String(arg)}`)
  }
  assert.ok(outputPath, "Missing --out <path> for --raw-only")
  return { outputPath: resolve(outputPath), ...(sysroot ? { sysroot: resolve(sysroot) } : {}) }
}

async function runCli(argv: readonly string[]): Promise<void> {
  const mode = argv[0]
  if (mode === CLI_MODE.PREPARE) {
    await prepareDashSources()
    return
  }
  if (mode === CLI_MODE.NATIVE) {
    console.log(await buildNativeOracle())
    return
  }
  if (mode === CLI_MODE.RAW_ONLY) {
    const parsed = parseRawOnlyCliArgs(argv.slice(1))
    const recipe: WasiBuildRecipe = parsed.sysroot
      ? { ...dashWasiRecipe, sysroot: parsed.sysroot }
      : dashWasiRecipe
    const built = await buildWasiDash({
      recipe,
      outputPath: parsed.outputPath,
      skipSysrootPrepare: parsed.sysroot !== undefined,
    })
    console.log(built.guest)
    return
  }
  assert.ok(mode === undefined, `Unknown mode: ${String(mode)}`)
  console.log(JSON.stringify(await stageDash(await buildWasiDash()), null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runCli(process.argv.slice(2))
}
