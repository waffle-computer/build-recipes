import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { test } from "bun:test"
import { YAML } from "bun"

const root = new URL("../../../", import.meta.url)
function read(path: string) {
  return readFileSync(new URL(path, root), "utf8")
}
function record(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value))
  return value
}
function parse(path: string) {
  return record(YAML.parse(read(path)))
}

test("the xargs and echo artifact checks verify the exact same-run inputs without invoking rustc in pair-qualify", () => {
  const source = read("packages/findutils/scripts/xargs-artifact.ts")
  for (const check of [
    "GITHUB_SHA",
    "GITHUB_RUN_ID",
    "GITHUB_RUN_ATTEMPT",
    "WAFFLE_PROOF_COMMIT",
    "dirty producer inputs",
    "verifyRecordedEnvironment",
    'verifyWasiGuest(wasmPath, { profile: "shared" })',
    "waffle-sdk.lock.json",
  ]) {
    assert.ok(source.includes(check), check)
  }
  const echoSource = read("packages/coreutils/scripts/echo-artifact.ts")
  assert.ok(echoSource.includes("verifyEchoPairEvidence"))
  assert.ok(echoSource.includes("verifyXargsArtifact"))
  assert.ok(!source.includes("preopen-scan.patch"))
  assert.ok(!echoSource.includes("preopen-scan.patch"))
})

test("CI runs build-family and dedicated post-build pair-qualify with shared wasi-libc-cache", () => {
  const ci = parse(".github/workflows/ci.yml")
  const jobs = record(ci.jobs)
  assert.ok("build-family" in jobs, "ci.yml missing build-family job")
  assert.ok("pair-qualify" in jobs, "ci.yml missing pair-qualify job")
  const buildAction = read(".github/actions/build-family/action.yml")
  assert.ok(buildAction.includes("./.github/actions/wasi-libc-cache"))
})

test("echo source, pin and copied upstream license are current and explicit", () => {
  const provenance = record(JSON.parse(read("packages/coreutils/provenance/echo.source.json")))
  const pin = "07763857f6b9a547742a994b58aef0ccd036198b"
  assert.equal(provenance.revision, pin)
  assert.equal(read("packages/coreutils/crates/echo/Cargo.toml").split(pin).length, 3)
  assert.equal(
    createHash("sha256").update(read("packages/coreutils/crates/echo/LICENSE")).digest("hex"),
    record(provenance.license).sha256,
  )
  assert.ok(!read("packages/coreutils/crates/echo/src/main.rs").includes("args_os"))
})
