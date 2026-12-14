import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { appendFileSync, realpathSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { WasiTarget } from "@waffle-os/runtime/tooling"
import {
  readCacheFileSafe,
  readCommittedSdkLock,
  sha256Hex,
  writeCacheFileAtomic,
} from "../tools/runtime-bootstrap.ts"
import { defaultSdkCacheDir, verifyAndLoadInstalledSdk } from "../tools/wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const DEFAULT_ARCHIVE_DIR = resolve(REPO_ROOT, ".waffle-cache", "wasi-libc", "archives")

const MODE = {
  DOWNLOAD_ONLY: "download-only",
  EXTRACT: "extract",
} as const

type ProvisionMode = (typeof MODE)[keyof typeof MODE]

interface ProvisionArgs {
  readonly mode: ProvisionMode
  readonly target: WasiTarget
  readonly archiveDir: string
  readonly githubEnv?: string
}

function parseProvisionArgs(argv: readonly string[]): ProvisionArgs {
  let mode: ProvisionMode | undefined
  let target: WasiTarget = "wasm32-wasip1"
  let archiveDir = DEFAULT_ARCHIVE_DIR
  let githubEnv: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--download-only") mode = MODE.DOWNLOAD_ONLY
    else if (arg === "--extract") mode = MODE.EXTRACT
    else if (arg === "--target") {
      const value = argv[++i]
      assert.ok(
        value === "wasm32-wasip1" || value === "wasm32-wasip1-threads",
        `Unsupported WASI target: ${String(value)}`,
      )
      target = value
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
  assert.ok(mode, "Specify either --download-only or --extract")
  return { mode, target, archiveDir, githubEnv }
}

async function main(): Promise<void> {
  const args = parseProvisionArgs(process.argv.slice(2))
  const lock = readCommittedSdkLock(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, {
    cacheDir: defaultSdkCacheDir(REPO_ROOT),
  })
  const pin = sdk.tooling.readWasiLibcPin(sdk.inputs.root)
  const sysroot = pin.sysroots[args.target]
  const fileName = `${sysroot.sha256}-${sysroot.asset}`
  const cachedPath = join(args.archiveDir, fileName)

  if (args.mode === MODE.DOWNLOAD_ONLY) {
    const existing = readCacheFileSafe(cachedPath)
    if (existing && sha256Hex(existing) === sysroot.sha256) {
      console.log(JSON.stringify({ target: args.target, cached: true, archive: cachedPath }))
      return
    }
    const response = await sdk.tooling.releaseDownload(sysroot.url, {
      expectedSha256: sysroot.sha256,
    })
    assert.ok(response.ok, `Failed to download ${sysroot.url}: HTTP ${response.status}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    assert.equal(sha256Hex(bytes), sysroot.sha256, `SHA-256 mismatch for ${sysroot.asset}`)
    writeCacheFileAtomic(args.archiveDir, fileName, bytes)
    console.log(JSON.stringify({ target: args.target, cached: false, archive: cachedPath }))
    return
  }

  const cached = readCacheFileSafe(cachedPath)
  assert.ok(cached, `Missing verified wasi-libc archive: ${cachedPath}`)
  assert.equal(sha256Hex(cached), sysroot.sha256, `Cached wasi-libc archive digest mismatch`)

  const sysrootCacheDir = resolve(REPO_ROOT, ".build", "wasi-libc")
  rmSync(sysrootCacheDir, { recursive: true, force: true })

  const envWithoutToken: NodeJS.ProcessEnv = {
    ...process.env,
    WAFFLE_WASI_LIBC_ARCHIVE: cachedPath,
  }
  delete envWithoutToken.GITHUB_TOKEN
  delete envWithoutToken.GH_TOKEN
  const [command, commandArgs] = sdk.tooling.wasiSysrootCommand({
    root: REPO_ROOT,
    waffle: sdk.inputs.root,
    target: args.target,
    env: envWithoutToken,
  })
  execFileSync(command, commandArgs, {
    cwd: REPO_ROOT,
    env: envWithoutToken,
    stdio: "inherit",
  })

  if (args.githubEnv) {
    appendFileSync(args.githubEnv, `WAFFLE_WASI_LIBC_ARCHIVE=${cachedPath}\n`, "utf8")
  }
  console.log(
    JSON.stringify({
      target: args.target,
      extracted: true,
      archive: cachedPath,
      sha256: sysroot.sha256,
    }),
  )
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  await main()
}
