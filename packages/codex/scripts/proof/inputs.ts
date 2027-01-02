import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import {
  readWasiLibcPin,
  runtimeBuildInputs,
  WASI_THREADS_TARGET,
} from "@waffle-os/runtime/tooling"
import { downloadVerifiedReleaseAsset } from "../../../../scripts/download-release-asset.ts"
import { downloadPinnedSdkArchives } from "../../../../scripts/resolve-wafflify-cli.ts"
import { ensureCachedArchive } from "../../../../tools/offline/archive-download.ts"
import { keepCrateArchives } from "../../../../tools/offline/crate-archives.ts"
import { RUST_SDK_LIBRARY } from "../../../../tools/release-schema.ts"
import { readCommittedSdkLock } from "../../../../tools/runtime-bootstrap.ts"
import lock from "../../sources.lock.json" with { type: "json" }
import { root, sources } from "../source.ts"
import { checkDigest } from "./digest.ts"
import { LOCK, REPO, type Context } from "./graph.ts"

const cache = join(REPO, ".waffle-cache")
const sdkCache = join(cache, "sdk")
const sdk = readCommittedSdkLock(REPO)
export const libc = readWasiLibcPin(runtimeBuildInputs().root)
export const sysroot = libc.sysroots[WASI_THREADS_TARGET]
export const RUNTIME = `runtime-${sdk.runtime.version}.tgz`
export const WASI = `wasi-sdk-${libc.wasiSdkVersion}-x86_64-linux.tar.gz`
export const DEPS = "deps"
export const UPSTREAM = "upstream"
export const GIT = "git-crates"
export const VENDOR_CONFIG = "git-sources.toml"
export const VENDOR = "vendored-sources"

type FilePin = { file: string; sha256: string; source: string; url?: string }
function libcAsset(file: string, sha256: string, url: string): FilePin {
  return { file, sha256, url, source: join(cache, "wasi-libc/archives", sha256 + "-" + file) }
}

export const dependencies: readonly FilePin[] = [
  {
    file: RUNTIME,
    sha256: sdk.runtime.sha256,
    source: join(sdkCache, "archives", `runtime-${sdk.runtime.version}-${sdk.runtime.sha256}.tgz`),
  },
  {
    file: sdk.wafflify.filename,
    sha256: sdk.wafflify.sha256,
    source: join(sdkCache, "archives", sdk.wafflify.sha256 + "-" + sdk.wafflify.filename),
  },
  libcAsset(libc.sourceAsset, libc.sourceSha256, libc.sourceUrl),
  libcAsset(sysroot.asset, sysroot.sha256, sysroot.url),
  {
    file: WASI,
    url: `https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-35/${WASI}`,
    sha256: "92848e3c1e3ba924d88489232ab916af7e7ff143ae9dd5f0e437ee0ba4e88d72",
    source: join(cache, "wasi-sdk/archives", WASI),
  },
  {
    file: lock.optimizer.archive,
    url: `https://github.com/WebAssembly/binaryen/releases/download/version_${lock.optimizer.version}/${lock.optimizer.archive}`,
    sha256: lock.optimizer.archiveSha256,
    source: join(cache, "binaryen/archives", lock.optimizer.archive),
  },
]

export async function keepDependencies(stage: string) {
  await downloadPinnedSdkArchives({ cacheDir: sdkCache })
  mkdirSync(join(stage, DEPS))
  for (const { file, sha256, source, url } of dependencies) {
    if (!existsSync(source) && url)
      await downloadVerifiedReleaseAsset({
        url,
        destination: source,
        expectedSha256: sha256,
        cacheDir: sdkCache,
      })
    checkDigest(source, sha256)
    copyFileSync(source, join(stage, DEPS, file))
  }
  const archives = Object.values(sources)
    .flat()
    .map(({ archive }) => archive)
  for (const archive of archives.concat(RUST_SDK_LIBRARY.archive))
    await ensureCachedArchive(archive, join(stage, UPSTREAM), join(root, ".build/archives"))
}

// Cargo rewrites inherited workspace fields for Git crates. The registry stays in xan's format.
export function keepCargo(input: Context, stage: string, scratch: string) {
  const { workspace, sdk, overrides, library, tools, env } = input
  const vendor = join(scratch, "vendor")
  const args = ["vendor", "--locked", "--versioned-dirs"].concat(overrides, vendor)
  const output = execFileSync("cargo", args, {
    cwd: workspace,
    env: sdk.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  })
  const { source } = Bun.TOML.parse(output) as { source: Record<string, { git?: string }> }
  const gitSources = Object.entries(source).filter(([, entry]) => entry.git)
  writeFileSync(
    join(stage, VENDOR_CONFIG),
    Bun.TOML.stringify({ source: Object.fromEntries(gitSources) }),
  )
  mkdirSync(join(stage, GIT))
  const locked = Bun.TOML.parse(readFileSync(join(workspace, LOCK), "utf8")) as {
    package: { name: string; version: string; source?: string }[]
  }
  for (const pkg of locked.package) {
    if (!pkg.source?.startsWith("git+")) continue
    const name = `${pkg.name}-${pkg.version}`
    renameSync(join(vendor, name), join(stage, GIT, name))
  }
  const ports = ["ports", "libc-source"].map((name) => join(sdk.root, "tools/rust-sdk", name))
  const manifests = ports.concat(library)
  for (const dir of manifests) {
    const args = ["fetch", "--locked", "--manifest-path", join(dir, "Cargo.toml")]
    execFileSync(tools.cargo, args, { cwd: sdk.root, env, stdio: "inherit" })
  }
  keepCrateArchives(
    manifests.concat(workspace).map((dir) => join(dir, LOCK)),
    join(stage, "crates"),
  )
}
