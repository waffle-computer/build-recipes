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
import { BASH_PROGRAM_ID, FAMILY } from "../../../tools/release-schema.ts"
import { readPinnedUpstreamArchive } from "../../../tools/runtime-bootstrap.ts"
import { withPinnedWafflifyPreparation } from "../../../tools/wafflify-cli.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { emitBashNotices, emitSourceLockCopy } from "./notices.ts"

export const bashPackageRoot = resolve(import.meta.dirname, "..")
export const monorepoRoot = resolve(bashPackageRoot, "../..")
const sourceKey = createHash("sha256").update(JSON.stringify(lock)).digest("hex")
export const bashSourcesRoot = resolve(bashPackageRoot, ".sources", sourceKey)
export const bashUpstreamDir = resolve(bashSourcesRoot, "bash")
export const bashTargetDir = ".build/bash"
export const bashReleaseDir = resolve(monorepoRoot, bashTargetDir, wasiTarget, "release")
export const nativeBashBinary = resolve(bashPackageRoot, ".build/native/bash")

const BASH_MAX_MEMORY_BYTES = 268_435_456
const BASH_STACK_SIZE_BYTES = 8_388_608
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

const BASH_CONFIGURE_FEATURES: readonly string[] = [
  "--without-bash-malloc",
  "--disable-nls",
  "--enable-net-redirections",
  "--enable-job-control",
  "--enable-readline",
]

const WASI_EMULATED_COMPILE_FLAGS: readonly string[] = [
  "-D_WASI_EMULATED_SIGNAL",
  "-D_WASI_EMULATED_PROCESS_CLOCKS",
  "-D_WASI_EMULATED_GETPID",
  "-D_WASI_EMULATED_MMAN",
]

const WASI_EMULATED_LINK_FLAGS: readonly string[] = [
  `-Wl,--max-memory=${BASH_MAX_MEMORY_BYTES}`,
  `-Wl,-z,stack-size=${BASH_STACK_SIZE_BYTES}`,
  "-lwasi-emulated-signal",
  "-lwasi-emulated-process-clocks",
  "-lwasi-emulated-getpid",
  "-lwasi-emulated-mman",
]

const BASH_CROSS_ANSWERS: Readonly<Record<string, string>> = {
  CFLAGS_FOR_BUILD: "-std=gnu17 -DCROSS_COMPILING",
  bash_cv_wexitstatus_offset: "8",
  bash_cv_getcwd_malloc: "yes",
  ac_cv_lib_dl_dlopen: "no",
  ac_cv_func_dlopen: "no",
  ac_cv_func_dlsym: "no",
  ac_cv_func_dlclose: "no",
}

export function bashLinkedRoute() {
  const route = findLinkedRoute(FAMILY.BASH, BASH_PROGRAM_ID, wasiTarget)
  assert.ok(route, "Missing linked route for bash/bash")
  return route
}

export const bashStartupRouteId = "bash-gnu-c"

export const bashWasiRecipe = {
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

export interface BashBuildConfig {
  readonly target: typeof wasiTarget
  readonly sdk: string
  readonly identity: string
  readonly sysroot: string
  readonly linker: string
  readonly processObject: string
  readonly forkObject: string
  readonly socketsObject: string
  readonly cFlags: readonly string[]
  readonly cLinkFlags: readonly string[]
}

export interface BashWasiBuildOptions {
  readonly recipe?: WasiBuildRecipe
  readonly config?: BashBuildConfig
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
  return process.env.BASH_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir()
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

export function bashSourceIdentity(): string {
  assert.equal(lock.patches.length, 0, "bash must carry zero upstream source patches")
  return createHash("sha256")
    .update(lock.upstream.bash.version)
    .update(lock.upstream.bash.archiveSha256)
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

function extractTermcapNotices(bashDir: string): string {
  const parts = lock.upstream.bash.bundledNotices.termcap.sourcePaths.map((sourcePath) => {
    const content = readFileSync(resolve(bashDir, sourcePath), "utf8")
    const endMarker = content.indexOf("/* Emacs")
    assert.ok(endMarker > 0, `Missing termcap license header in ${sourcePath}`)
    return `${content.slice(0, endMarker).trimEnd()}\n`
  })
  return parts.join("\n")
}

function checkExtractedLicenses(bashDir = bashUpstreamDir): void {
  const bash = lock.upstream.bash
  assert.equal(
    sha256Hex(readFileSync(resolve(bashDir, "COPYING"))),
    bash.licenseSha256,
    "bash COPYING checksum mismatch",
  )
  assert.equal(
    sha256Hex(readFileSync(resolve(bashPackageRoot, bash.licensePath))),
    bash.licenseSha256,
    "Tracked LICENSE.bash checksum mismatch",
  )
  const readline = bash.bundledNotices.readline
  assert.equal(
    sha256Hex(readFileSync(resolve(bashDir, readline.sourcePath))),
    readline.sha256,
    "bash bundled Readline COPYING checksum mismatch",
  )
  assert.equal(
    sha256Hex(readFileSync(resolve(bashPackageRoot, readline.licensePath))),
    readline.sha256,
    "Tracked LICENSE.readline checksum mismatch",
  )
  const termcap = bash.bundledNotices.termcap
  const trackedTermcap = readFileSync(resolve(bashPackageRoot, termcap.licensePath))
  assert.equal(
    trackedTermcap.toString("utf8"),
    extractTermcapNotices(bashDir),
    "Tracked NOTICE.termcap.txt differs from extracted termcap headers",
  )
  assert.equal(sha256Hex(trackedTermcap), termcap.sha256, "Tracked NOTICE.termcap.txt checksum")
  verifyCompiledNotices(familyUpstream(FAMILY.BASH), {
    pin: bash.archiveSha256,
    root: bashDir,
  })
}

function verifyPublishedSources(sourcesRoot: string, identity: string): void {
  const receiptPath = resolve(sourcesRoot, ".waffle-source")
  const bashDir = resolve(sourcesRoot, "bash")
  assert.equal(readFileSync(receiptPath, "utf8"), identity, "bash source receipt mismatch")
  assert.ok(existsSync(bashDir), "Missing prepared bash source directory")
  checkExtractedLicenses(bashDir)
}

export async function prepareBashSources(): Promise<void> {
  const identity = bashSourceIdentity()
  const receiptPath = resolve(bashSourcesRoot, ".waffle-source")
  if (existsSync(receiptPath)) {
    verifyPublishedSources(bashSourcesRoot, identity)
    return
  }
  assert.ok(!existsSync(bashSourcesRoot), `Unverified source directory present: ${bashSourcesRoot}`)

  const bash = lock.upstream.bash
  const bashBytes = await downloadVerified(
    bash.archive,
    bash.archiveBytes,
    bash.archiveSha256,
    "bash",
  )

  const sourcesParent = dirname(bashSourcesRoot)
  mkdirSync(sourcesParent, { recursive: true })
  const stage = mkdtempSync(resolve(sourcesParent, ".stage-"))
  let published = false
  try {
    const tarball = resolve(stage, "bash.tar.gz")
    const bashStage = resolve(stage, "bash")
    writeFileSync(tarball, bashBytes)
    mkdirSync(bashStage)
    executeBounded(
      "tar",
      ["--no-same-owner", "-xzf", tarball, "--strip-components=1", "-C", bashStage],
      stage,
    )
    rmSync(tarball, { force: true })
    checkExtractedLicenses(bashStage)
    writeFileSync(resolve(stage, ".waffle-source"), identity)
    renameSync(stage, bashSourcesRoot)
    published = true
  } finally {
    if (!published) rmSync(stage, { recursive: true, force: true })
  }
}

export function bashMainEnvpObjectPath(sysroot: string): string {
  return resolve(sysroot, "lib", wasiTarget, "waffle-main-envp.o")
}

export function formatBashWasiFlags(options: {
  readonly config: BashBuildConfig
  readonly buildDir: string
  readonly baseEnv?: NodeJS.ProcessEnv
}): {
  readonly cFlags: string
  readonly configureLdFlags: string
  readonly linkLdFlags: string
  readonly mainEnvpObject: string
  readonly env: NodeJS.ProcessEnv
} {
  const { config, buildDir } = options
  assert.ok(
    config.cFlags.includes("-D_WAFFLE_CONTINUATION_FORK"),
    "bash must compile with -D_WAFFLE_CONTINUATION_FORK",
  )
  assert.ok(
    config.cLinkFlags.some((flag) => flag.endsWith("waffle-process.o")),
    "bash must link waffle-process.o",
  )
  assert.ok(
    config.cLinkFlags.some((flag) => flag.endsWith("waffle-continuation-fork.o")),
    "bash must link waffle-continuation-fork.o",
  )
  assert.ok(
    config.cLinkFlags.some((flag) => flag.endsWith("waffle-sockets.o")),
    "bash must link waffle-sockets.o",
  )
  const mainEnvpObject = bashMainEnvpObjectPath(config.sysroot)
  const cFlags = ["-DNEED_EXTERN_PC", "-Oz", "-flto", `-ffile-prefix-map=${buildDir}=bash`]
    .concat(config.cFlags, WASI_EMULATED_COMPILE_FLAGS)
    .join(" ")
  const configureLdFlags = config.cLinkFlags.concat(WASI_EMULATED_LINK_FLAGS).join(" ")
  const linkLdFlags = `${configureLdFlags} ${mainEnvpObject}`
  const env: NodeJS.ProcessEnv = {
    ...(options.baseEnv ?? process.env),
    ...BASH_CROSS_ANSWERS,
    TMPDIR: scratchBase(),
    CC: `${config.linker} --target=${wasiTarget} --sysroot=${config.sysroot}`,
    AR: resolve(config.sdk, "bin/llvm-ar"),
    RANLIB: resolve(config.sdk, "bin/llvm-ranlib"),
    CC_FOR_BUILD: "cc",
    CFLAGS: cFlags,
    LDFLAGS: configureLdFlags,
  }
  return { cFlags, configureLdFlags, linkLdFlags, mainEnvpObject, env }
}

function defaultVerifyWasiBash(wasmPath: string, sdk: string): void {
  verifyLinkedInventoryArtifacts([{ routeId: bashStartupRouteId, wasmPath }], { sdk })
}

export async function buildNativeOracle(): Promise<string> {
  await prepareBashSources()
  const base = scratchBase()
  mkdirSync(base, { recursive: true })
  const work = mkdtempSync(resolve(base, "waffle-bash-native-"))
  try {
    const bashWork = resolve(work, "bash")
    cpSync(bashUpstreamDir, bashWork, { recursive: true, preserveTimestamps: true })
    executeBounded("./configure", BASH_CONFIGURE_FEATURES, bashWork)
    executeBounded("make", [`-j${BUILD_PARALLELISM}`], bashWork)
    const built = resolve(bashWork, "bash")
    assert.ok(existsSync(built), `Native bash binary missing: ${built}`)
    mkdirSync(dirname(nativeBashBinary), { recursive: true })
    const stagedNative = `${nativeBashBinary}.tmp-${process.pid}`
    try {
      copyFileSync(built, stagedNative)
      renameSync(stagedNative, nativeBashBinary)
    } catch (error) {
      rmSync(stagedNative, { force: true })
      throw error
    }
    writeFileSync(
      `${nativeBashBinary}.json`,
      `${JSON.stringify(
        {
          bashVersion: lock.upstream.bash.version,
          archiveSha256: lock.upstream.bash.archiveSha256,
          executableSha256: sha256Hex(readFileSync(nativeBashBinary)),
          compiler: executeBounded("cc", ["--version"], work).toString("utf8").split("\n")[0],
        },
        null,
        2,
      )}\n`,
    )
    return nativeBashBinary
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export async function buildWasiBash(options: BashWasiBuildOptions = {}): Promise<{
  readonly guest: string
  readonly sdk: string
  readonly identity: string
  readonly sysroot: string
  readonly processObject: string
  readonly forkObject: string
  readonly socketsObject: string
  readonly mainEnvpObject: string
  readonly linker: string
}> {
  const route = bashLinkedRoute()
  const recipe = options.recipe ?? bashWasiRecipe
  assert.equal(recipe.target ?? wasiTarget, route.target, "bash requires wasm32-wasip1 target")
  await (options.prepare ?? prepareBashSources)()
  const execute = options.execute ?? executeBounded
  const verify = options.verify ?? defaultVerifyWasiBash
  const bashSource = options.sourceDir ?? bashUpstreamDir
  const config: BashBuildConfig =
    options.config ??
    (wasiBuildConfiguration(recipe, {
      profile: true,
      forkProfile: route.forkProfile,
      sockets: true,
    }) as BashBuildConfig)
  if (!options.skipSysrootPrepare && !options.config) {
    const [sysrootCmd, sysrootArgs] = wasiSysrootCommand(recipe)
    execute(sysrootCmd, sysrootArgs, recipe.root)
  }

  const base = scratchBase()
  mkdirSync(base, { recursive: true })
  const work = mkdtempSync(resolve(base, "waffle-bash-wasi-"))
  try {
    const bashWork = resolve(work, "bash")
    cpSync(bashSource, bashWork, { recursive: true, preserveTimestamps: true })
    const flags = formatBashWasiFlags({ config, buildDir: bashWork })
    if (!options.execute) {
      assert.ok(
        existsSync(flags.mainEnvpObject),
        `Missing required 3-arg main startup object: ${flags.mainEnvpObject}`,
      )
    }
    execute(
      "./configure",
      [`--host=${wasiTarget}`, "--build=x86_64-pc-linux-gnu"].concat(BASH_CONFIGURE_FEATURES),
      bashWork,
      { env: flags.env },
    )
    execute(
      "make",
      [`-j${BUILD_PARALLELISM}`, "shell.o", `CFLAGS=${flags.cFlags} -fno-inline`],
      bashWork,
      {
        env: flags.env,
      },
    )
    execute("make", [`-j${BUILD_PARALLELISM}`, `LDFLAGS=${flags.linkLdFlags}`], bashWork, {
      env: flags.env,
    })

    const built = resolve(bashWork, "bash")
    assert.ok(existsSync(built), `WASI bash binary missing: ${built}`)
    const guest = options.outputPath ?? resolve(options.releaseDir ?? bashReleaseDir, "bash.wasm")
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
      socketsObject: config.socketsObject,
      mainEnvpObject: flags.mainEnvpObject,
      linker: config.linker,
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export async function stageBash(built: Awaited<ReturnType<typeof buildWasiBash>>) {
  const route = bashLinkedRoute()
  const distDir = resolve(bashPackageRoot, "dist")
  mkdirSync(distDir, { recursive: true })
  const destination = resolve(distDir, "bash.wasm")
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
    bashVersion: lock.upstream.bash.version,
    bashArchiveSha256: lock.upstream.bash.archiveSha256,
    patches: lock.patches,
    libcRecipeIdentity: built.identity,
    libcSha256: sha256Hex(readFileSync(resolve(built.sysroot, "lib", wasiTarget, "libc.a"))),
    processObjectSha256: sha256Hex(readFileSync(built.processObject)),
    forkObjectSha256: sha256Hex(readFileSync(built.forkObject)),
    socketsObjectSha256: sha256Hex(readFileSync(built.socketsObject)),
    mainEnvpObjectSha256: sha256Hex(readFileSync(built.mainEnvpObject)),
    raw: { bytes: raw.length, sha256: sha256Hex(raw) },
    final: { bytes: final.length, sha256: sha256Hex(final) },
    brotli: { bytes: brotli.length, sha256: sha256Hex(brotli) },
    gzip: { bytes: gzip.length, sha256: sha256Hex(gzip) },
    operation: derivation.operation,
    transformer: derivation.transformer,
    compiler: executeBounded(built.linker, ["--version"], bashPackageRoot)
      .toString("utf8")
      .split("\n")[0],
  }
  writeFileSync(resolve(distDir, "bash.sizes.json"), `${JSON.stringify(receipt, null, 2)}\n`)
  emitBashNotices()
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
    await prepareBashSources()
    return
  }
  if (mode === CLI_MODE.NATIVE) {
    console.log(await buildNativeOracle())
    return
  }
  if (mode === CLI_MODE.RAW_ONLY) {
    const parsed = parseRawOnlyCliArgs(argv.slice(1))
    const recipe: WasiBuildRecipe = parsed.sysroot
      ? { ...bashWasiRecipe, sysroot: parsed.sysroot }
      : bashWasiRecipe
    const built = await buildWasiBash({
      recipe,
      outputPath: parsed.outputPath,
      skipSysrootPrepare: parsed.sysroot !== undefined,
    })
    console.log(built.guest)
    return
  }
  assert.ok(mode === undefined, `Unknown mode: ${String(mode)}`)
  console.log(JSON.stringify(await stageBash(await buildWasiBash()), null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runCli(process.argv.slice(2))
}
