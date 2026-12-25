import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type {
  PackedProgramOperation,
  ProgramPreparation,
  ReleaseDownloadOptions,
  WafflifyProcessOperation,
} from "@waffle-os/runtime/tooling"
import {
  runProcessGroupAsync,
  runProcessGroupSync,
  type ProcessGroupAsyncOptions,
} from "./process-group.ts"
import {
  readCacheFileSafe,
  readCommittedSdkLock,
  sha256Hex,
  verifyRuntimeBeforeImport,
  writeCacheFileAtomic,
  type RuntimeBootstrapOptions,
  type VerifiedRuntimeTarball,
} from "./runtime-bootstrap.ts"
import { functionNames } from "./function-names.ts"
import { BASH_PROGRAM_ID, GIT_PROGRAM_ID } from "./release-schema.ts"
import { deriveWafflifyReleaseUrl, type WaffleSdkLock } from "./sdk-lock.ts"

const EXPECTED_ARCHIVE_MEMBERS = ["LICENSE", "dependency-licenses.txt", "wafflify"] as const
const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46] as const
const DEFAULT_PROCESS_TIMEOUT_MS = 120_000
const DEFAULT_ABI_TIMEOUT_MS = 15_000

export type ToolingModule = typeof import("@waffle-os/runtime/tooling")

export type VerifiedInstalledSdk = {
  readonly lock: WaffleSdkLock
  readonly tarball: VerifiedRuntimeTarball
  readonly inputs: ReturnType<ToolingModule["runtimeBuildInputs"]>
  readonly tooling: ToolingModule
}

export type ResolvedWafflifyCli = {
  readonly executablePath: string
  readonly binarySha256: string
  readonly archiveSha256: string
  readonly archiveBytes: number
  readonly dispose: () => void
}

export type ResolveWafflifyOptions = {
  readonly cacheDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly fetch?: ReleaseDownloadOptions["fetch"]
  readonly archiveBytes?: Uint8Array
}

export type WafflifyAbiReport = {
  readonly abi_revision: number
  readonly fork_profile: string
}

export type PinnedPreparationOptions = {
  readonly timeoutMs?: number
  readonly killGraceMs?: number
  readonly signal?: AbortSignal
  readonly cancelFile?: string
  readonly expectedBinarySha256?: string
}

export { readCommittedSdkLock, runProcessGroupAsync, runProcessGroupSync, sha256Hex }

function cleanupScratchPreservingError(scratch: string, primaryError: unknown): void {
  try {
    rmSync(scratch, { recursive: true, force: true })
  } catch (cleanupError) {
    if (primaryError !== undefined) return
    throw cleanupError
  }
}

export async function verifyAndLoadInstalledSdk(
  repoRoot: string,
  lock: WaffleSdkLock,
  options: RuntimeBootstrapOptions = {},
): Promise<VerifiedInstalledSdk> {
  const tarball = await verifyRuntimeBeforeImport(repoRoot, lock, options)
  const toolingUrl = pathToFileURL(tarball.toolingEntryPath).href
  const tooling = (await import(toolingUrl)) as ToolingModule
  const inputs = tooling.runtimeBuildInputs()
  if (realpathSync(inputs.root) !== tarball.installedRoot) {
    throw new Error(
      `Resolved runtime root "${inputs.root}" does not match verified checkout install "${tarball.installedRoot}"`,
    )
  }
  if (inputs.version !== lock.runtime.version) {
    throw new Error(
      `Installed runtime version ${inputs.version} !== locked ${lock.runtime.version}`,
    )
  }
  if (inputs.waffleHostInterface !== lock.runtime.waffleHostInterface) {
    throw new Error(
      `Installed waffleHostInterface ${inputs.waffleHostInterface} !== locked ${lock.runtime.waffleHostInterface}`,
    )
  }
  if (inputs.transformer.commit !== lock.runtime.kernelCommit) {
    throw new Error(
      `Installed transformer commit ${inputs.transformer.commit} !== locked kernel commit ${lock.runtime.kernelCommit}`,
    )
  }
  if (inputs.revision !== lock.wafflify.revision) {
    throw new Error(
      `Installed wafflify revision ${inputs.revision} !== locked ${lock.wafflify.revision}`,
    )
  }
  if (inputs.interruptRevision !== lock.wafflify.interruptRevision) {
    throw new Error(
      `Installed interruptRevision ${inputs.interruptRevision} !== locked ${lock.wafflify.interruptRevision}`,
    )
  }
  return { lock, tarball, inputs, tooling }
}

export function verifyWafflifyArchiveBytes(
  archiveBytes: Uint8Array,
  lock: WaffleSdkLock,
  tooling: Pick<ToolingModule, "readDeterministicTarGzEntries">,
): ReadonlyMap<string, Buffer> {
  if (archiveBytes.byteLength !== lock.wafflify.bytes) {
    throw new Error(
      `wafflify archive size ${archiveBytes.byteLength} does not match locked ${lock.wafflify.bytes}`,
    )
  }
  const digest = sha256Hex(archiveBytes)
  if (digest !== lock.wafflify.sha256) {
    throw new Error(
      `wafflify archive sha256 ${digest} does not match locked ${lock.wafflify.sha256}`,
    )
  }
  const parsed = tooling.readDeterministicTarGzEntries(archiveBytes, lock.wafflify.filename, false)
  if (parsed.symlinks.size > 0) {
    throw new Error(`${lock.wafflify.filename} must not contain symlinks`)
  }
  if (parsed.directories.size > 0) {
    throw new Error(`${lock.wafflify.filename} must not contain directories`)
  }
  const actualNames = Array.from(parsed.files.keys()).toSorted()
  const expectedNames = EXPECTED_ARCHIVE_MEMBERS.toSorted()
  if (
    actualNames.length !== expectedNames.length ||
    actualNames.some((member, index) => member !== expectedNames[index])
  ) {
    throw new Error(
      `${lock.wafflify.filename} must contain exact members [${expectedNames.join(", ")}], got [${actualNames.join(", ")}]`,
    )
  }
  const binary = parsed.files.get("wafflify")
  if (!binary || binary.byteLength < 64) {
    throw new Error(`${lock.wafflify.filename} contains an invalid wafflify executable`)
  }
  for (let index = 0; index < ELF_MAGIC.length; index += 1) {
    if (binary[index] !== ELF_MAGIC[index]) {
      throw new Error(`${lock.wafflify.filename} wafflify member is not an ELF executable`)
    }
  }
  return parsed.files
}

function tryReadCachedWafflifyArchive(
  archiveDir: string | undefined,
  archiveFilename: string,
  lock: WaffleSdkLock,
  tooling: Pick<ToolingModule, "readDeterministicTarGzEntries">,
): Uint8Array | undefined {
  if (!archiveDir) return undefined
  const cachedPath = join(archiveDir, archiveFilename)
  const cachedBytes = readCacheFileSafe(cachedPath)
  if (!cachedBytes) return undefined
  verifyWafflifyArchiveBytes(cachedBytes, lock, tooling)
  return cachedBytes
}

async function fetchPinnedWafflifyArchive(
  lock: WaffleSdkLock,
  options: ResolveWafflifyOptions,
  tooling: Pick<ToolingModule, "releaseDownload" | "readDeterministicTarGzEntries">,
): Promise<Uint8Array> {
  if (options.archiveBytes) return options.archiveBytes
  const archiveDir = options.cacheDir ? join(options.cacheDir, "archives") : undefined
  const archiveFilename = `${lock.wafflify.sha256}-${lock.wafflify.filename}`
  const cached = tryReadCachedWafflifyArchive(archiveDir, archiveFilename, lock, tooling)
  if (cached) return cached
  const url = deriveWafflifyReleaseUrl(lock.wafflify.tag, lock.wafflify.filename)
  const response = await tooling.releaseDownload(url, {
    expectedSha256: lock.wafflify.sha256,
    env: options.env,
    fetch: options.fetch,
  })
  if (!response.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${response.status} ${response.statusText}`)
  }
  const downloaded = new Uint8Array(await response.arrayBuffer())
  verifyWafflifyArchiveBytes(downloaded, lock, tooling)
  if (archiveDir) {
    writeCacheFileAtomic(archiveDir, archiveFilename, downloaded)
  }
  return downloaded
}

export async function resolvePinnedWafflifyCli(
  lock: WaffleSdkLock,
  tooling: Pick<ToolingModule, "releaseDownload" | "readDeterministicTarGzEntries">,
  options: ResolveWafflifyOptions = {},
): Promise<ResolvedWafflifyCli> {
  const archiveBytes = await fetchPinnedWafflifyArchive(lock, options, tooling)
  const members = verifyWafflifyArchiveBytes(archiveBytes, lock, tooling)
  const scratch = mkdtempSync(join(tmpdir(), "waffle-wafflify-cli-"))
  let primaryError: unknown
  try {
    for (const member of EXPECTED_ARCHIVE_MEMBERS) {
      const content = members.get(member)
      if (!content) throw new Error(`Missing verified member ${member}`)
      const targetPath = join(scratch, member)
      writeFileSync(targetPath, content)
      if (member === "wafflify") chmodSync(targetPath, 0o755)
    }
    const executablePath = join(scratch, "wafflify")
    const binaryBytes = members.get("wafflify")!
    return {
      executablePath,
      binarySha256: sha256Hex(binaryBytes),
      archiveSha256: lock.wafflify.sha256,
      archiveBytes: lock.wafflify.bytes,
      dispose: () => rmSync(scratch, { recursive: true, force: true }),
    }
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    if (primaryError !== undefined) {
      cleanupScratchPreservingError(scratch, primaryError)
    }
  }
}

export function createPinnedWafflifyPreparation(
  executablePath: string,
  tooling: Pick<ToolingModule, "createWafflifyPreparation">,
  options: PinnedPreparationOptions = {},
): ProgramPreparation<WafflifyProcessOperation> {
  if (!executablePath || !existsSync(executablePath)) {
    throw new Error(`Missing pinned wafflify executable at "${executablePath}"`)
  }
  const resolvedExecutable = realpathSync(executablePath)
  if (options.expectedBinarySha256) {
    const actualSha = sha256Hex(readFileSync(resolvedExecutable))
    if (actualSha !== options.expectedBinarySha256) {
      throw new Error(
        `wafflify executable digest ${actualSha} !== expected ${options.expectedBinarySha256}`,
      )
    }
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS
  return tooling.createWafflifyPreparation((bytes, profile) => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-wafflify-run-"))
    let primaryError: unknown
    try {
      const inputPath = join(scratch, "input.wasm")
      const outputPath = join(scratch, "output.wasm")
      const receiptPath = join(scratch, "receipt.json")
      writeFileSync(inputPath, bytes)
      runProcessGroupSync(
        resolvedExecutable,
        [
          "process",
          inputPath,
          "-o",
          outputPath,
          "--json",
          "--receipt",
          receiptPath,
          "--profile",
          profile,
        ],
        {
          timeoutMs,
          killGraceMs: options.killGraceMs,
          signal: options.signal,
          cancelFile: options.cancelFile,
        },
      )
      const wasm = new Uint8Array(readFileSync(outputPath))
      const receipt: unknown = JSON.parse(readFileSync(receiptPath, "utf8"))
      return { wasm, receipt }
    } catch (error) {
      primaryError = error
      throw error
    } finally {
      cleanupScratchPreservingError(scratch, primaryError)
    }
  })
}

export async function verifyWafflifyBinaryAbi(
  executablePath: string,
  options: ProcessGroupAsyncOptions = {},
): Promise<WafflifyAbiReport> {
  const { stdout } = await runProcessGroupAsync(executablePath, ["abi", "--json"], {
    timeoutMs: options.timeoutMs ?? DEFAULT_ABI_TIMEOUT_MS,
    killGraceMs: options.killGraceMs,
    signal: options.signal,
  })
  const parsed: unknown = JSON.parse(stdout)
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("wafflify abi --json did not return a JSON object")
  }
  const record = parsed as Record<string, unknown>
  if (
    typeof record.abi_revision !== "number" ||
    !Number.isSafeInteger(record.abi_revision) ||
    record.abi_revision <= 0 ||
    typeof record.fork_profile !== "string" ||
    record.fork_profile.length === 0
  ) {
    throw new Error("wafflify abi --json returned an invalid ABI payload")
  }
  return {
    abi_revision: record.abi_revision,
    fork_profile: record.fork_profile,
  }
}

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "..")

export function defaultSdkCacheDir(
  repoRoot = DEFAULT_REPO_ROOT,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env.WAFFLE_SDK_CACHE_DIR ?? join(repoRoot, ".waffle-cache", "sdk")
}

/**
 * The functions that are on the stack when these programs usually fork, as a list of names. Smaller
 * programs that fork need none: they have all their copies inside.
 */
const USUAL_FORK_LISTS: Readonly<Record<string, string>> = {
  [BASH_PROGRAM_ID]: "packages/bash/usual-forks.json",
  [GIT_PROGRAM_ID]: "packages/git-wasi/usual-forks.json",
}

/**
 * The linker and the optimizer number functions that have the same name in the source, and another build gives other
 * numbers. So a list has the name in the source, which stands for all of them.
 */
const NUMBERED_NAME = /_\d+$/

/** The list of a program, or nothing when it has none. All its copies for `fork` are then in one file. */
export function usualForks(
  programId: string,
  repoRoot = DEFAULT_REPO_ROOT,
): readonly string[] | undefined {
  const path = USUAL_FORK_LISTS[programId]
  if (path === undefined) return undefined
  const names: unknown = JSON.parse(readFileSync(join(repoRoot, path), "utf8"))
  if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) {
    throw new Error(`${path} must be a list of function names`)
  }
  const numbered = names.filter((name) => NUMBERED_NAME.test(name))
  if (numbered.length > 0) {
    throw new Error(`${path} names functions by a number that changes: ${numbered.join(", ")}`)
  }
  return names
}

/** The names in `forks`, and after them the numbered names of the other functions that the source calls the same. */
export function withNumberedForks(
  forks: readonly string[],
  names: readonly string[],
): readonly string[] {
  const listed = new Set(forks)
  const numbered = names.filter(
    (name) => NUMBERED_NAME.test(name) && listed.has(name.replace(NUMBERED_NAME, "")),
  )
  return forks.concat(numbered)
}

/** Packs with the functions in `forks`, and fails the build when the program doesn't have one of them. */
function packingWithForks(
  programId: string,
  forks: readonly string[],
  packWith: (usualForks: readonly string[]) => ProgramPreparation<PackedProgramOperation>,
): ProgramPreparation<PackedProgramOperation> {
  return {
    ...packWith(forks),
    prepare(stripped, named) {
      if (named === undefined) throw new Error(`The usual forks of ${programId} need its names`)
      const usual = withNumberedForks(forks, functionNames(named))
      const prepared = packWith(usual).prepare(stripped, named)
      const { unknownForks } = prepared.operation.packed
      if (unknownForks.length > 0) {
        throw new Error(
          `The list of usual forks of ${programId} names functions that it doesn't have: ${unknownForks.join(", ")}`,
        )
      }
      return prepared
    },
  }
}

/**
 * Prepares and packs the program with this ID, which is the name of its file without `.wasm`. A test that stages another
 * program under the ID gives its own `forks`.
 */
export type ProgramPreparationById = (
  programId: string,
  forks?: readonly string[],
) => ProgramPreparation<PackedProgramOperation>

export async function createPinnedProgramPreparation(
  executablePath: string,
  tooling: Pick<ToolingModule, "createWafflifyPreparation" | "loadProgramPacking">,
  options: PinnedPreparationOptions = {},
  repoRoot = DEFAULT_REPO_ROOT,
): Promise<ProgramPreparationById> {
  const preparation = createPinnedWafflifyPreparation(executablePath, tooling, options)
  const packing = await tooling.loadProgramPacking()
  return (id, forks = usualForks(id, repoRoot)) => {
    if (forks === undefined) return packing(preparation, { id })
    return packingWithForks(id, forks, (usual) => packing(preparation, { id, usualForks: usual }))
  }
}

export async function withPinnedProgramPreparation<T>(
  run: (prepare: ProgramPreparationById) => T | Promise<T>,
  options: {
    readonly repoRoot?: string
    readonly cacheDir?: string
    readonly env?: NodeJS.ProcessEnv
  } = {},
): Promise<T> {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT
  const env = options.env ?? process.env
  const cacheDir = options.cacheDir ?? defaultSdkCacheDir(repoRoot, env)
  const lock = readCommittedSdkLock(repoRoot)
  const sdk = await verifyAndLoadInstalledSdk(repoRoot, lock, { cacheDir })
  const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir, env })
  try {
    const prepare = await createPinnedProgramPreparation(
      resolved.executablePath,
      sdk.tooling,
      { expectedBinarySha256: resolved.binarySha256 },
      repoRoot,
    )
    return await run(prepare)
  } finally {
    resolved.dispose()
  }
}
