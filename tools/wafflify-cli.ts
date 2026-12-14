import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import {
  createWafflifyPreparation,
  readDeterministicTarGzEntries,
  releaseDownload,
  runtimeBuildInputs,
  type ProgramPreparation,
  type ReleaseDownloadOptions,
  type WafflifyProcessOperation,
} from "@waffle-os/runtime/tooling"
import {
  SDK_LOCK_CONSTANTS,
  deriveWafflifyReleaseUrl,
  parseWaffleSdkLockJson,
  type WaffleSdkLock,
} from "./sdk-lock.ts"

const EXPECTED_ARCHIVE_MEMBERS = ["LICENSE", "dependency-licenses.txt", "wafflify"] as const
const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46] as const
const DEFAULT_PROCESS_TIMEOUT_MS = 120_000
const WAFFLIFY_LOCK_FILE = "waffle-sdk.lock.json"

export type VerifiedInstalledSdk = {
  readonly lock: WaffleSdkLock
  readonly inputs: ReturnType<typeof runtimeBuildInputs>
}

export type ResolvedWafflifyCli = {
  readonly executablePath: string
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

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function readCommittedSdkLock(repoRoot: string): WaffleSdkLock {
  const lockPath = resolve(repoRoot, WAFFLIFY_LOCK_FILE)
  return parseWaffleSdkLockJson(readFileSync(lockPath, "utf8"))
}

export function verifyInstalledSdkAgainstLock(
  repoRoot: string,
  lock: WaffleSdkLock,
  inputs: ReturnType<typeof runtimeBuildInputs> = runtimeBuildInputs(),
): VerifiedInstalledSdk {
  const manifestPath = resolve(repoRoot, "package.json")
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    readonly dependencies?: Readonly<Record<string, string>>
  }
  const declaredVersion = manifest.dependencies?.[SDK_LOCK_CONSTANTS.runtimePackageName]
  if (declaredVersion !== lock.runtime.version) {
    throw new Error(
      `package.json pins ${SDK_LOCK_CONSTANTS.runtimePackageName}@${String(declaredVersion)}, expected exact ${lock.runtime.version}`,
    )
  }
  const installedLink = resolve(repoRoot, "node_modules", SDK_LOCK_CONSTANTS.runtimePackageName)
  if (!existsSync(installedLink)) {
    throw new Error(`Missing installed ${SDK_LOCK_CONSTANTS.runtimePackageName} under ${repoRoot}`)
  }
  const expectedRoot = realpathSync(installedLink)
  if (realpathSync(inputs.root) !== expectedRoot) {
    throw new Error(
      `Resolved runtime root "${inputs.root}" does not match checkout install "${expectedRoot}"`,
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
  return { lock, inputs }
}

export function verifyWafflifyArchiveBytes(
  archiveBytes: Uint8Array,
  lock: WaffleSdkLock,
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
  const parsed = readDeterministicTarGzEntries(archiveBytes, lock.wafflify.filename, false)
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

function defaultCacheArchivePath(lock: WaffleSdkLock, cacheDir?: string): string | null {
  if (!cacheDir) return null
  return join(cacheDir, `${lock.wafflify.sha256}-${lock.wafflify.filename}`)
}

async function fetchPinnedWafflifyArchive(
  lock: WaffleSdkLock,
  options: ResolveWafflifyOptions,
): Promise<Uint8Array> {
  if (options.archiveBytes) return options.archiveBytes
  const cachedPath = defaultCacheArchivePath(lock, options.cacheDir)
  if (cachedPath && existsSync(cachedPath)) {
    const cachedBytes = new Uint8Array(readFileSync(cachedPath))
    verifyWafflifyArchiveBytes(cachedBytes, lock)
    return cachedBytes
  }
  const url = deriveWafflifyReleaseUrl(lock.wafflify.tag, lock.wafflify.filename)
  const response = await releaseDownload(url, {
    expectedSha256: lock.wafflify.sha256,
    env: options.env,
    fetch: options.fetch,
  })
  if (!response.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${response.status} ${response.statusText}`)
  }
  const downloaded = new Uint8Array(await response.arrayBuffer())
  verifyWafflifyArchiveBytes(downloaded, lock)
  if (cachedPath) {
    mkdirSync(dirname(cachedPath), { recursive: true })
    const tempPath = `${cachedPath}.${process.pid}.tmp`
    writeFileSync(tempPath, downloaded)
    try {
      statSync(tempPath)
      writeFileSync(cachedPath, downloaded)
    } finally {
      rmSync(tempPath, { force: true })
    }
  }
  return downloaded
}

export async function resolvePinnedWafflifyCli(
  lock: WaffleSdkLock,
  options: ResolveWafflifyOptions = {},
): Promise<ResolvedWafflifyCli> {
  const archiveBytes = await fetchPinnedWafflifyArchive(lock, options)
  const members = verifyWafflifyArchiveBytes(archiveBytes, lock)
  const scratch = mkdtempSync(join(tmpdir(), "waffle-wafflify-cli-"))
  try {
    for (const member of EXPECTED_ARCHIVE_MEMBERS) {
      const content = members.get(member)
      if (!content) throw new Error(`Missing verified member ${member}`)
      const targetPath = join(scratch, member)
      writeFileSync(targetPath, content)
      if (member === "wafflify") chmodSync(targetPath, 0o755)
    }
    const executablePath = join(scratch, "wafflify")
    return {
      executablePath,
      archiveSha256: lock.wafflify.sha256,
      archiveBytes: lock.wafflify.bytes,
      dispose: () => rmSync(scratch, { recursive: true, force: true }),
    }
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true })
    throw error
  }
}

export function createPinnedWafflifyPreparation(
  executablePath: string,
  options: { readonly timeoutMs?: number } = {},
): ProgramPreparation<WafflifyProcessOperation> {
  if (!executablePath || !existsSync(executablePath)) {
    throw new Error(`Missing pinned wafflify executable at "${executablePath}"`)
  }
  const resolvedExecutable = realpathSync(executablePath)
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS
  return createWafflifyPreparation((bytes, profile) => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-wafflify-run-"))
    try {
      const inputPath = join(scratch, "input.wasm")
      const outputPath = join(scratch, "output.wasm")
      const receiptPath = join(scratch, "receipt.json")
      writeFileSync(inputPath, bytes)
      const result = spawnSync(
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
          stdio: ["ignore", "pipe", "pipe"],
          timeout: timeoutMs,
          killSignal: "SIGKILL",
        },
      )
      if (result.error) throw result.error
      if (result.status !== 0) {
        const stderr = result.stderr?.toString("utf8") ?? ""
        throw new Error(`wafflify exited with status ${String(result.status)}: ${stderr}`)
      }
      const wasm = new Uint8Array(readFileSync(outputPath))
      const receipt: unknown = JSON.parse(readFileSync(receiptPath, "utf8"))
      return { wasm, receipt }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
}

export type WafflifyAbiReport = {
  readonly abi_revision: number
  readonly fork_profile: string
}

export function verifyWafflifyBinaryAbi(executablePath: string): WafflifyAbiReport {
  const raw = execFileSync(executablePath, ["abi", "--json"], { encoding: "utf8" })
  const parsed: unknown = JSON.parse(raw)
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
