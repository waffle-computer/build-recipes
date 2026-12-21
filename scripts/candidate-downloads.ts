import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { verifyKernel } from "./candidate-install.ts"

export const KERNEL_ASSETS = [
  {
    url: "https://github.com/EmbarkStudios/cargo-about/releases/download/0.9.3/cargo-about-0.9.3-x86_64-unknown-linux-musl.tar.gz",
    sha256: "3ad1e94ea1e63d69d1961f4fb15ccbbe9575d906111f96d2cb4dce6df48f71b4",
  },
  {
    url: "https://github.com/WebAssembly/binaryen/releases/download/version_133/binaryen-version_133-x86_64-linux.tar.gz",
    sha256: "2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489",
  },
] as const
type PinnedAsset = { readonly url: string; readonly sha256: string }
type Download = (url: string, options: { expectedSha256: string }) => Promise<Response>

// Only the verified kernel's downloader handles authenticated transport and atomic cache writes.
export async function prefetch(assets: readonly PinnedAsset[], download: Download) {
  for (const { url, sha256 } of assets) {
    const response = await download(url, { expectedSha256: sha256 })
    assert.ok(response.ok && response.body, `Pinned download failed (${response.status})`)
    const hash = createHash("sha256")
    for await (const chunk of response.body) hash.update(chunk)
    assert.equal(hash.digest("hex"), sha256, "pinned release digest mismatch")
  }
}

if (import.meta.main) {
  const kernel = resolve(".build/candidate-kernel")
  verifyKernel(kernel)
  assert.ok(process.env.CI_RELEASE_CACHE, "missing per-job kernel cache")
  const { releaseDownload } = await import(resolve(kernel, "tools/ci-release-download.ts"))
  await prefetch(KERNEL_ASSETS, releaseDownload)
}
