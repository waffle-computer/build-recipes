import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { readDeterministicTarGz, runtimeBuildInputs } from "@waffle-os/runtime/tooling"
import { LOCK } from "./graph.ts"

interface LockedPackage {
  name: string
  version: string
  source?: string
}

function packages(lock: Buffer) {
  const parsed = Bun.TOML.parse(lock.toString("utf8")) as { package: LockedPackage[] }
  return parsed.package
}

// Cargo's workspace lock includes tests and other platforms. Waffle replaces libc from its own lock.
export function lockedPackages(workspace: string) {
  const path = join(runtimeBuildInputs().root, "tooling/program/rust-sdk.tar.gz")
  const sdk = readDeterministicTarGz(readFileSync(path), path)
  const lock = sdk.get("tools/rust-sdk/libc-source/Cargo.lock")
  assert.ok(lock, "Missing SDK libc source lock")
  const libc = packages(lock).find((pkg) => pkg.name === "libc")
  assert.ok(libc, "Missing SDK libc package")
  const entries = packages(readFileSync(join(workspace, LOCK)))
  entries.push(libc)
  return new Map(entries.map((pkg) => [`${pkg.name}@${pkg.version}`, pkg]))
}

export function checkLockedPackages(
  locked: ReadonlyMap<string, LockedPackage>,
  outsideGraphs: readonly string[],
  recorded: ReadonlySet<string>,
) {
  const expected = new Set(locked.keys())
  for (const id of outsideGraphs) assert.ok(expected.delete(id), `Unexpected unused package: ${id}`)
  for (const id of expected) assert.ok(recorded.has(id), `Missing locked package: ${id}`)
  for (const id of recorded) assert.ok(expected.has(id), `Unexpected inventory package: ${id}`)
}
