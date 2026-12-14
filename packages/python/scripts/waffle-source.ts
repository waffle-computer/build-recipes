import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { runtimeBuildInputs, wasiCommandPath } from "@waffle-os/runtime/tooling"
import { readCommittedSdkLock } from "../../../tools/runtime-bootstrap.ts"

export interface InstalledRuntimeIdentity {
  readonly name: "@waffle-os/runtime"
  readonly version: string
  readonly commit: string
  readonly sha256: string
  readonly waffleHostInterface: number
  readonly commandRunnerSha256: string
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

/**
 * Identify the exact installed `@waffle-os/runtime` SDK and packaged command runner before any
 * producer work. Fails closed if `waffle-sdk.lock.json` disagrees with the installed package.
 */
export function auditWaffleSource(repository: string): InstalledRuntimeIdentity {
  const lock = readCommittedSdkLock(repository)
  const inputs = runtimeBuildInputs()
  const installedRoot = realpathSync(inputs.root)
  const pkgPath = resolve(installedRoot, "package.json")
  assert.ok(existsSync(pkgPath), `Missing installed runtime package.json at ${pkgPath}`)
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    readonly name?: unknown
    readonly version?: unknown
    readonly gitHead?: unknown
    readonly waffleHostInterface?: unknown
  }
  assert.equal(pkg.name, "@waffle-os/runtime", "Installed runtime package name mismatch")
  assert.equal(
    pkg.version,
    lock.runtime.version,
    `Installed runtime version (${String(pkg.version)}) !== locked ${lock.runtime.version}`,
  )
  assert.equal(
    pkg.gitHead,
    lock.runtime.kernelCommit,
    `Installed runtime gitHead (${String(pkg.gitHead)}) !== locked ${lock.runtime.kernelCommit}`,
  )
  assert.equal(
    pkg.waffleHostInterface,
    lock.runtime.waffleHostInterface,
    `Installed runtime host interface (${String(pkg.waffleHostInterface)}) !== locked ${lock.runtime.waffleHostInterface}`,
  )
  assert.equal(
    inputs.waffleHostInterface,
    lock.runtime.waffleHostInterface,
    `runtimeBuildInputs host interface (${inputs.waffleHostInterface}) !== locked ${lock.runtime.waffleHostInterface}`,
  )
  const runnerPath = wasiCommandPath()
  assert.ok(existsSync(runnerPath), `Missing packaged WASI command runner at ${runnerPath}`)
  const commandRunnerSha256 = sha256Hex(readFileSync(runnerPath))
  return {
    name: "@waffle-os/runtime",
    version: lock.runtime.version,
    commit: lock.runtime.kernelCommit,
    sha256: lock.runtime.sha256,
    waffleHostInterface: lock.runtime.waffleHostInterface,
    commandRunnerSha256,
  }
}
