import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import pins from "../.github/candidate-sdk.json"
import { readCommittedSdkLock, sha256Hex } from "../tools/runtime-bootstrap.ts"
import {
  verifyAndLoadInstalledSdk,
  resolvePinnedWafflifyCli,
  verifyWafflifyBinaryAbi,
} from "../tools/wafflify-cli.ts"

const RUNTIME = "@waffle-os/runtime"
const HOST = "127.0.0.1"
const PORT = 32408
const ROOT = resolve(import.meta.dirname, "..")
const CACHE = join(ROOT, ".waffle-cache/sdk")
const runtimePath = (sha: string, version: string) => `/${sha}/runtime-${version}.tgz`

export function verifyKernel(kernel: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: kernel, encoding: "utf8" }).trim()
  assert.equal(git("rev-parse", "HEAD"), pins.kernel)
  assert.equal(git("status", "--porcelain"), "", "dirty kernel checkout")
  assert.equal(
    sha256Hex(readFileSync(join(kernel, ".github/workflows/release.yml"))),
    pins.releaseWorkflow,
  )
}

// The kernel source stamps do not include runner-supplied Rust flags.
// Pin the resulting module as well, even when the upstream stamp matches.
export function checkWasmInputs(kernel: string) {
  const runtime = join(kernel, "packages/waffle")
  for (const [name, directory] of [
    ["wafflify", "interrupt"],
    ["network", "browser/net"],
  ] as const) {
    const stem = join(runtime, directory, name)
    const expected = pins.wasm[name]
    assert.equal(
      readFileSync(stem + ".input-hash", "utf8"),
      expected.source,
      name + " source stamp mismatch",
    )
    assert.equal(
      sha256Hex(readFileSync(stem + ".wasm")),
      expected.sha256,
      name + " module mismatch",
    )
  }
}

export function checkPacks(root: string, runtime: Buffer, archive: Buffer) {
  assert.equal(sha256Hex(readFileSync(join(root, "waffle-sdk.lock.json"))), pins.sdkLock)
  const lock = readCommittedSdkLock(root)
  assert.equal(lock.runtime.kernelCommit, pins.kernel)
  assert.equal(sha256Hex(runtime), lock.runtime.sha256, "runtime archive mismatch")
  assert.equal(sha256Hex(archive), lock.wafflify.sha256, "CLI archive mismatch")
  const file = join(root, "bun.lock")
  const frozen = Bun.JSONC.parse(readFileSync(file, "utf8")) as {
    packages: Record<typeof RUNTIME, [string, string, unknown, string]>
  }
  const [name, url, , integrity] = frozen.packages[RUNTIME]
  const path = runtimePath(lock.runtime.sha256, lock.runtime.version)
  assert.equal(url, `http://${HOST}:${PORT}${path}`)
  assert.equal(name, `${RUNTIME}@${lock.runtime.version}`)
  assert.equal(integrity, "sha512-" + createHash("sha512").update(runtime).digest("base64"))
  return { lock, path }
}

async function install(path: string, runtime: Buffer, temporary: string) {
  assert.ok(!existsSync(join(ROOT, "node_modules")), "need a fresh checkout")
  const isolated = mkdtempSync(join(temporary, "recipe-install-"))
  try {
    const server = Bun.serve({
      hostname: HOST,
      port: PORT,
      fetch(request) {
        if (request.method === "GET" && new URL(request.url).pathname === path)
          return new Response(new Uint8Array(runtime))
        return new Response(null, { status: 404 })
      },
    })
    try {
      const child = Bun.spawn(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], {
        cwd: ROOT,
        stdout: "inherit",
        stderr: "inherit",
        env: { ...process.env, BUN_INSTALL_CACHE_DIR: isolated },
      })
      assert.equal(await child.exited, 0, "frozen install failed")
    } finally {
      await server.stop(true)
    }
  } finally {
    rmSync(isolated, { recursive: true, force: true })
  }
}

export async function verifyCli(root: string, runtime: Buffer, archive: Buffer) {
  const { lock } = checkPacks(root, runtime, archive)
  const sdk = await verifyAndLoadInstalledSdk(root, lock, {
    archiveBytes: runtime,
    skipNetwork: true,
  })
  const cli = await resolvePinnedWafflifyCli(lock, sdk.tooling, { archiveBytes: archive })
  try {
    assert.equal(cli.binarySha256, pins.cliBinary)
    const abi = await verifyWafflifyBinaryAbi(cli.executablePath)
    assert.equal(abi.abi_revision, pins.abi)
    assert.equal(abi.fork_profile, pins.profile)
    return {
      kernel: pins.kernel,
      runtime: lock.runtime.sha256,
      archive: cli.archiveSha256,
      binary: cli.binarySha256,
      abi,
    }
  } finally {
    cli.dispose()
  }
}

if (import.meta.main) {
  const lock = readCommittedSdkLock(ROOT)
  const fromArtifact = process.argv[3] === "--artifact"
  const kernel = resolve(ROOT, ".build/candidate-kernel")
  if (!fromArtifact) {
    verifyKernel(kernel)
    checkWasmInputs(kernel)
  }
  const incoming = join(process.env.RUNNER_TEMP!, "candidate-sdk")
  const npm = fromArtifact ? incoming : join(kernel, ".build/runtime-npm/runtime")
  const cli = fromArtifact ? incoming : join(process.env.RUNNER_TEMP!, "candidate-assets")
  const runtime = readFileSync(join(npm, `runtime-${lock.runtime.version}.tgz`))
  const archive = readFileSync(join(cli, lock.wafflify.filename))
  const { path } = checkPacks(ROOT, runtime, archive)
  // Bun caches resolution before node_modules exists. Verify in a fresh process.
  const mode = process.argv[2]
  if (mode === "--install") {
    await install(path, runtime, process.env.RUNNER_TEMP!)
    process.exit(0)
  }
  assert.equal(mode, "--verify")
  const identity = await verifyCli(ROOT, runtime, archive)
  const files = join(CACHE, "archives")
  mkdirSync(files, { recursive: true })
  writeFileSync(
    join(files, `runtime-${lock.runtime.version}-${lock.runtime.sha256}.tgz`),
    runtime,
    { flag: "wx" },
  )
  writeFileSync(join(files, `${lock.wafflify.sha256}-${lock.wafflify.filename}`), archive, {
    flag: "wx",
  })
  console.log(JSON.stringify(identity))
}
