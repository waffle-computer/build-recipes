// Exercise the exact checked-out downloader with in-memory responses and a disposable cache.
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { sha256Hex } from "../tools/runtime-bootstrap.ts"
import { verifyKernel } from "./candidate-install.ts"
import { KERNEL_ASSETS, prefetch } from "./candidate-downloads.ts"

const kernel = resolve(".build/candidate-kernel")
verifyKernel(kernel)
const { releaseDownload, releaseCacheKey } = await import(
  join(kernel, "tools/ci-release-download.ts")
)
const cache = mkdtempSync(join(tmpdir(), "kernel-asset-fixture-"))
const payload = "fixture bytes"
const assets = KERNEL_ASSETS.map(({ url }) => ({ url, sha256: sha256Hex(Buffer.from(payload)) }))
const env = { GITHUB_ACTIONS: "true", CI_RELEASE_CACHE: cache }
let calls = 0
const fixture = async (url: string, options: { expectedSha256: string }, mode: string) => {
  const name = url.split("/").at(-1)!
  const fetch = async (input: string, init: RequestInit) => {
    calls++
    assert.equal(init.redirect, "manual")
    if (mode === "missing") return new Response(null, { status: 404 })
    if (input.includes("/tags/"))
      return Response.json({
        assets: [{ name, url: "https://api.github.com/repos/fixture/repo/releases/assets/1" }],
      })
    if (mode === "failed") return new Response(null, { status: 403 })
    return new Response(mode === "corrupt" ? "bad" : payload)
  }
  return releaseDownload(url, { ...options, env, token: "fixture-only", fetch })
}
const run = (mode: string) => prefetch(assets, (url, options) => fixture(url, options, mode))
const withoutToken = () =>
  prefetch(assets, (url, options) =>
    releaseDownload(url, {
      ...options,
      env,
      fetch: () => {
        throw new Error("no transport expected")
      },
    }),
  )
try {
  await assert.rejects(withoutToken(), /require GITHUB_TOKEN/)
  for (const mode of ["missing", "failed", "corrupt"]) {
    await assert.rejects(run(mode), /metadata failed|asset failed|digest|SHA-256/)
    assert.deepEqual(readdirSync(cache), [])
  }
  calls = 0
  await run("ok")
  assert.equal(calls, 4)
  assert.equal(readdirSync(cache).length, 2)
  await withoutToken()
  writeFileSync(join(cache, releaseCacheKey(assets[0]!.url)), "changed")
  await assert.rejects(withoutToken(), /require GITHUB_TOKEN/)
  await assert.rejects(run("failed"), /asset failed/)
  await assert.rejects(withoutToken(), /require GITHUB_TOKEN/)
  await run("ok")
  await withoutToken()
  console.log(
    "Empty, failed, corrupt, warm and repaired kernel release caches verified with fixtures",
  )
} finally {
  rmSync(cache, { recursive: true, force: true })
}
