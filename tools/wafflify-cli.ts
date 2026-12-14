import { spawn, spawnSync } from "node:child_process"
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
import { join } from "node:path"
import type {
  ProgramPreparation,
  ReleaseDownloadOptions,
  WafflifyProcessOperation,
} from "@waffle-os/runtime/tooling"
import {
  assertNoSymlinkPath,
  readCommittedSdkLock,
  sha256Hex,
  verifyRuntimeBeforeImport,
  writeCacheFileAtomic,
  type RuntimeBootstrapOptions,
  type VerifiedRuntimeTarball,
} from "./runtime-bootstrap.ts"
import { deriveWafflifyReleaseUrl, type WaffleSdkLock } from "./sdk-lock.ts"

const EXPECTED_ARCHIVE_MEMBERS = ["LICENSE", "dependency-licenses.txt", "wafflify"] as const
const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46] as const
const DEFAULT_PROCESS_TIMEOUT_MS = 120_000
const DEFAULT_ABI_TIMEOUT_MS = 15_000
const TIMEOUT_EXIT_CODE = 124
const TIMEOUT_KILL_EXIT_CODE = 137

type ToolingModule = typeof import("@waffle-os/runtime/tooling")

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

export { readCommittedSdkLock, sha256Hex }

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
  const tooling = await import("@waffle-os/runtime/tooling")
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

export async function verifyWafflifyArchiveBytes(
  archiveBytes: Uint8Array,
  lock: WaffleSdkLock,
  tooling?: Pick<ToolingModule, "readDeterministicTarGzEntries">,
): Promise<ReadonlyMap<string, Buffer>> {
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
  const tarReader = tooling ?? (await import("@waffle-os/runtime/tooling"))
  const parsed = tarReader.readDeterministicTarGzEntries(
    archiveBytes,
    lock.wafflify.filename,
    false,
  )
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

async function fetchPinnedWafflifyArchive(
  lock: WaffleSdkLock,
  options: ResolveWafflifyOptions,
  tooling: Pick<ToolingModule, "releaseDownload" | "readDeterministicTarGzEntries">,
): Promise<Uint8Array> {
  if (options.archiveBytes) return options.archiveBytes
  const archiveDir = options.cacheDir ? join(options.cacheDir, "archives") : undefined
  const archiveFilename = `${lock.wafflify.sha256}-${lock.wafflify.filename}`
  if (archiveDir) {
    const cachedPath = join(archiveDir, archiveFilename)
    if (existsSync(cachedPath)) {
      assertNoSymlinkPath(cachedPath, archiveDir)
      const cachedBytes = new Uint8Array(readFileSync(cachedPath))
      await verifyWafflifyArchiveBytes(cachedBytes, lock, tooling)
      return cachedBytes
    }
  }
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
  await verifyWafflifyArchiveBytes(downloaded, lock, tooling)
  if (archiveDir) {
    writeCacheFileAtomic(archiveDir, archiveFilename, downloaded)
  }
  return downloaded
}

export async function resolvePinnedWafflifyCli(
  lock: WaffleSdkLock,
  options: ResolveWafflifyOptions = {},
  tooling?: Pick<ToolingModule, "releaseDownload" | "readDeterministicTarGzEntries">,
): Promise<ResolvedWafflifyCli> {
  const sdk = tooling ?? (await import("@waffle-os/runtime/tooling"))
  const archiveBytes = await fetchPinnedWafflifyArchive(lock, options, sdk)
  const members = await verifyWafflifyArchiveBytes(archiveBytes, lock, sdk)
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

function runProcessGroupSync(
  executablePath: string,
  args: readonly string[],
  timeoutMs: number,
): { readonly stdout: string; readonly stderr: string } {
  const timeoutSec = Math.max(0.05, timeoutMs / 1000).toFixed(3)
  const result = spawnSync(
    "timeout",
    ["--signal=TERM", "--kill-after=1s", `${timeoutSec}s`, executablePath, ...args],
    {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    },
  )
  if (result.error) throw result.error
  if (result.status === TIMEOUT_EXIT_CODE || result.status === TIMEOUT_KILL_EXIT_CODE) {
    throw new Error(`Command timed out after ${timeoutMs}ms: ${executablePath}`)
  }
  if (result.status !== 0) {
    throw new Error(`Command exited with status ${String(result.status)}: ${result.stderr ?? ""}`)
  }
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

export async function runProcessGroupAsync(
  executablePath: string,
  args: readonly string[],
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ABI_TIMEOUT_MS
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executablePath, args, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let timedOut = false
    let aborted = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, sig)
      } catch {
        // Process group already exited.
      }
    }

    const terminate = (reason: "timeout" | "abort") => {
      if (reason === "timeout") timedOut = true
      else aborted = true
      killGroup("SIGTERM")
      killTimer = setTimeout(() => killGroup("SIGKILL"), 1_000)
    }

    const timer = setTimeout(() => terminate("timeout"), timeoutMs)
    const onAbort = () => terminate("abort")
    if (options.signal) {
      if (options.signal.aborted) terminate("abort")
      else options.signal.addEventListener("abort", onAbort, { once: true })
    }

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk))
    child.on("error", (error) => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      options.signal?.removeEventListener("abort", onAbort)
      rejectPromise(error)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      options.signal?.removeEventListener("abort", onAbort)
      const stdout = Buffer.concat(stdoutChunks).toString("utf8")
      const stderr = Buffer.concat(stderrChunks).toString("utf8")
      if (aborted) {
        rejectPromise(new Error(`Command aborted: ${executablePath}`))
        return
      }
      if (timedOut) {
        rejectPromise(new Error(`Command timed out after ${timeoutMs}ms: ${executablePath}`))
        return
      }
      if (code !== 0) {
        rejectPromise(new Error(`Command exited with status ${String(code)}: ${stderr}`))
        return
      }
      resolvePromise({ stdout, stderr })
    })
  })
}

export function createPinnedWafflifyPreparation(
  executablePath: string,
  tooling: Pick<ToolingModule, "createWafflifyPreparation">,
  options: { readonly timeoutMs?: number; readonly expectedBinarySha256?: string } = {},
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
        timeoutMs,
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
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
): Promise<WafflifyAbiReport> {
  const { stdout } = await runProcessGroupAsync(executablePath, ["abi", "--json"], {
    timeoutMs: options.timeoutMs ?? DEFAULT_ABI_TIMEOUT_MS,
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
