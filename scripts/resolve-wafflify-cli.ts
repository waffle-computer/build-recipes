import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { assertNoSymlinkPath, readCommittedSdkLock, sha256Hex } from "../tools/runtime-bootstrap.ts"
import {
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
  verifyWafflifyBinaryAbi,
  type ResolvedWafflifyCli,
} from "../tools/wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}

function disposePreservingPrimaryError(dispose: () => void, primaryError: unknown): void {
  try {
    dispose()
  } catch (cleanupError) {
    if (primaryError !== undefined) return
    throw cleanupError
  }
}

export type ProvisionWafflifyOptions = {
  readonly repoRoot?: string
  readonly cacheDir: string
  readonly outDir: string
  readonly githubEnv?: string
  readonly resolveCli?: () => Promise<ResolvedWafflifyCli>
  readonly verifyAbi?: typeof verifyWafflifyBinaryAbi
}

export async function provisionVerifiedWafflify(options: ProvisionWafflifyOptions): Promise<{
  readonly executablePath: string
  readonly binarySha256: string
  readonly abi: { readonly abi_revision: number; readonly fork_profile: string }
}> {
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const resolved = options.resolveCli
    ? await options.resolveCli()
    : await (async () => {
        const lock = readCommittedSdkLock(repoRoot)
        const sdk = await verifyAndLoadInstalledSdk(repoRoot, lock, { cacheDir: options.cacheDir })
        return await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: options.cacheDir })
      })()
  const verifyAbi = options.verifyAbi ?? verifyWafflifyBinaryAbi
  let primaryError: unknown
  try {
    assertNoSymlinkPath(options.outDir)
    mkdirSync(options.outDir, { recursive: true })
    const destination = join(options.outDir, "wafflify")
    assertNoSymlinkPath(destination)
    const verifiedBytes = readFileSync(resolved.executablePath)
    const tempPath = join(
      options.outDir,
      `.wafflify.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
    )
    try {
      writeFileSync(tempPath, verifiedBytes, { flag: "wx", mode: 0o755 })
      chmodSync(tempPath, 0o755)
      renameSync(tempPath, destination)
    } catch (error) {
      rmSync(tempPath, { force: true })
      throw error
    }
    const actualSha = sha256Hex(readFileSync(destination))
    if (actualSha !== resolved.binarySha256) {
      throw new Error(`Exported wafflify digest ${actualSha} !== verified ${resolved.binarySha256}`)
    }
    const abi = await verifyAbi(destination)
    if (options.githubEnv) {
      appendFileSync(options.githubEnv, `WAFFLIFY_CLI=${destination}\n`, "utf8")
    }
    return { executablePath: destination, binarySha256: resolved.binarySha256, abi }
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    disposePreservingPrimaryError(resolved.dispose, primaryError)
  }
}

async function runCli(argv: readonly string[]): Promise<void> {
  const cacheDir = flagValue(argv, "--cache-dir") ?? join(REPO_ROOT, ".waffle-cache", "sdk")
  const outDir =
    flagValue(argv, "--out-dir") ??
    join(tmpdir(), `waffle-wafflify-bin-${process.pid}-${Date.now()}`)
  const githubEnv = flagValue(argv, "--github-env")
  const result = await provisionVerifiedWafflify({ cacheDir, outDir, githubEnv })
  process.stdout.write(`${JSON.stringify(result)}\n`)
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  await runCli(process.argv.slice(2))
}
