import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { appendFileSync, realpathSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { WASI_THREADS_TARGET, wasiTarget, type WasiTarget } from "@waffle-os/runtime/tooling"
import {
  readCacheFileSafe,
  readCommittedSdkLock,
  sha256Hex,
  writeCacheFileAtomic,
} from "../tools/runtime-bootstrap.ts"
import {
  defaultSdkCacheDir,
  verifyAndLoadInstalledSdk,
  type VerifiedInstalledSdk,
} from "../tools/wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const DEFAULT_ARCHIVE_DIR = resolve(REPO_ROOT, ".waffle-cache", "wasi-libc", "archives")

const MODE = {
  DOWNLOAD_ONLY: "download-only",
  DOWNLOAD_ALL: "download-all",
  EXTRACT: "extract",
} as const

type ProvisionMode = (typeof MODE)[keyof typeof MODE]

interface ProvisionArgs {
  readonly mode: ProvisionMode
  readonly targets: readonly WasiTarget[]
  readonly archiveDir: string
  readonly githubEnv?: string
}

function parseTargets(raw: string): WasiTarget[] {
  const parts = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  assert.ok(parts.length > 0, "Specify at least one WASI target")
  const unique: WasiTarget[] = []
  for (const part of parts) {
    assert.ok(
      part === wasiTarget || part === WASI_THREADS_TARGET,
      `Unsupported WASI target: ${part}`,
    )
    if (!unique.includes(part)) unique.push(part)
  }
  return unique
}

function parseProvisionArgs(argv: readonly string[]): ProvisionArgs {
  let mode: ProvisionMode | undefined
  let targets: WasiTarget[] = ["wasm32-wasip1"]
  let archiveDir = DEFAULT_ARCHIVE_DIR
  let githubEnv: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--download-only") mode = MODE.DOWNLOAD_ONLY
    else if (arg === "--download-all") mode = MODE.DOWNLOAD_ALL
    else if (arg === "--extract") mode = MODE.EXTRACT
    else if (arg === "--target" || arg === "--targets") {
      const value = argv[++i]
      assert.ok(value, `Missing value for ${arg}`)
      targets = parseTargets(value)
    } else if (arg === "--archive-dir") {
      const value = argv[++i]
      assert.ok(value, "Missing value for --archive-dir")
      archiveDir = resolve(value)
    } else if (arg === "--github-env") {
      githubEnv = argv[++i]
      assert.ok(githubEnv, "Missing value for --github-env")
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  assert.ok(mode, "Specify one of --download-only, --download-all, or --extract")
  return { mode, targets, archiveDir, githubEnv }
}

async function ensureCachedArchive(
  sdk: VerifiedInstalledSdk,
  archiveDir: string,
  url: string,
  assetName: string,
  expectedSha256: string,
): Promise<{ readonly cached: boolean; readonly archive: string }> {
  const fileName = `${expectedSha256}-${assetName}`
  const cachedPath = join(archiveDir, fileName)
  const existing = readCacheFileSafe(cachedPath)
  if (existing && sha256Hex(existing) === expectedSha256) {
    return { cached: true, archive: cachedPath }
  }
  const response = await sdk.tooling.releaseDownload(url, { expectedSha256 })
  assert.ok(response.ok, `Failed to download ${url}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(sha256Hex(bytes), expectedSha256, `SHA-256 mismatch for ${assetName}`)
  writeCacheFileAtomic(archiveDir, fileName, bytes)
  return { cached: false, archive: cachedPath }
}

async function main(): Promise<void> {
  const args = parseProvisionArgs(process.argv.slice(2))
  const lock = readCommittedSdkLock(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, {
    cacheDir: defaultSdkCacheDir(REPO_ROOT),
  })
  const pin = sdk.tooling.readWasiLibcPin(sdk.inputs.root)

  if (args.mode === MODE.DOWNLOAD_ALL) {
    const assets = [
      { url: pin.sourceUrl, asset: pin.sourceAsset, sha256: pin.sourceSha256 },
      {
        url: pin.sysroots["wasm32-wasip1"].url,
        asset: pin.sysroots["wasm32-wasip1"].asset,
        sha256: pin.sysroots["wasm32-wasip1"].sha256,
      },
      {
        url: pin.sysroots["wasm32-wasip1-threads"].url,
        asset: pin.sysroots["wasm32-wasip1-threads"].asset,
        sha256: pin.sysroots["wasm32-wasip1-threads"].sha256,
      },
    ]
    const results = []
    for (const item of assets) {
      results.push(
        await ensureCachedArchive(sdk, args.archiveDir, item.url, item.asset, item.sha256),
      )
    }
    console.log(JSON.stringify({ archives: results }))
    return
  }

  if (args.mode === MODE.DOWNLOAD_ONLY) {
    const source = await ensureCachedArchive(
      sdk,
      args.archiveDir,
      pin.sourceUrl,
      pin.sourceAsset,
      pin.sourceSha256,
    )
    const downloaded = []
    for (const target of args.targets) {
      const sysroot = pin.sysroots[target]
      const result = await ensureCachedArchive(
        sdk,
        args.archiveDir,
        sysroot.url,
        sysroot.asset,
        sysroot.sha256,
      )
      downloaded.push({ target, ...result })
    }
    console.log(JSON.stringify({ source, targets: downloaded }))
    return
  }

  // Wipe extracted sysroots once, then verify and extract every requested target afresh.
  const sysrootCacheDir = resolve(REPO_ROOT, ".build", "wasi-libc")
  rmSync(sysrootCacheDir, { recursive: true, force: true })

  const extracted = []
  let singleArchivePath: string | undefined
  for (const target of args.targets) {
    const sysroot = pin.sysroots[target]
    const fileName = `${sysroot.sha256}-${sysroot.asset}`
    const cachedPath = join(args.archiveDir, fileName)
    const cached = readCacheFileSafe(cachedPath)
    assert.ok(cached, `Missing verified wasi-libc archive: ${cachedPath}`)
    assert.equal(
      sha256Hex(cached),
      sysroot.sha256,
      `Cached wasi-libc archive digest mismatch: ${target}`,
    )

    const envWithoutToken: NodeJS.ProcessEnv = {
      ...process.env,
      WAFFLE_WASI_LIBC_ARCHIVE: cachedPath,
    }
    delete envWithoutToken.GITHUB_TOKEN
    delete envWithoutToken.GH_TOKEN
    const [command, commandArgs] = sdk.tooling.wasiSysrootCommand({
      root: REPO_ROOT,
      waffle: sdk.inputs.root,
      target,
      env: envWithoutToken,
    })
    execFileSync(command, commandArgs, {
      cwd: REPO_ROOT,
      env: envWithoutToken,
      stdio: "inherit",
    })
    singleArchivePath = cachedPath
    extracted.push({ target, extracted: true, archive: cachedPath, sha256: sysroot.sha256 })
  }

  if (args.githubEnv && args.targets.length === 1 && singleArchivePath) {
    appendFileSync(args.githubEnv, `WAFFLE_WASI_LIBC_ARCHIVE=${singleArchivePath}\n`, "utf8")
  }
  console.log(JSON.stringify({ targets: extracted }))
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  await main()
}
