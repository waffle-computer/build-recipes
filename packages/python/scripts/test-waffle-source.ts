import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { repositoryRoot } from "./build-python.ts"
import { auditWaffleSource } from "./waffle-source.ts"

test("Python audits the installed SDK against waffle-sdk.lock.json and rejects drift", () => {
  const identity = auditWaffleSource(repositoryRoot)
  assert.equal(identity.name, "@waffle-os/runtime")
  assert.match(identity.commit, /^[0-9a-f]{40}$/)
  assert.match(identity.sha256, /^[0-9a-f]{64}$/)
  assert.match(identity.commandRunnerSha256, /^[0-9a-f]{64}$/)
  assert.ok(Number.isSafeInteger(identity.waffleHostInterface) && identity.waffleHostInterface > 0)

  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const scratch = mkdtempSync(resolve(parent, "runtime-audit-"))
  try {
    const lock = JSON.parse(readFileSync(resolve(repositoryRoot, "waffle-sdk.lock.json"), "utf8"))
    writeFileSync(
      resolve(scratch, "waffle-sdk.lock.json"),
      JSON.stringify({
        ...lock,
        runtime: {
          ...lock.runtime,
          version: "0.0.999",
          url: "https://registry.npmjs.org/@waffle-os/runtime/-/runtime-0.0.999.tgz",
        },
        wafflify: {
          ...lock.wafflify,
          tag: "@waffle-os/relay@0.0.999",
        },
      }),
    )
    assert.throws(() => auditWaffleSource(scratch), /version/)

    writeFileSync(
      resolve(scratch, "waffle-sdk.lock.json"),
      JSON.stringify({ ...lock, runtime: { ...lock.runtime, kernelCommit: "0".repeat(40) } }),
    )
    assert.throws(() => auditWaffleSource(scratch), /gitHead/)

    writeFileSync(
      resolve(scratch, "waffle-sdk.lock.json"),
      JSON.stringify({ ...lock, runtime: { ...lock.runtime, waffleHostInterface: 999 } }),
    )
    assert.throws(() => auditWaffleSource(scratch), /host interface/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
