import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { appendFileSync, readFileSync } from "node:fs"
import {
  assertLowerHex64,
  assertPlainObject,
  assertPositiveSafeInt,
  parseStrictJson,
} from "../tools/json-strict.ts"
import { CANONICAL_PROGRAMS } from "../tools/release-schema.ts"
import { sha256Hex } from "../tools/runtime-bootstrap.ts"
import { CANDIDATE_FAMILIES } from "./verify-program-candidate.ts"
import type { Identity } from "./candidate-attempt.ts"

type Family = (typeof CANDIDATE_FAMILIES)[number]
const FIELDS = ["repo", "controller", "source", "runId", "attempt"] as const
export function currentAttempt(): Identity {
  const source = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  assert.equal(source, process.env.CANDIDATE_SOURCE, "unexpected candidate checkout")
  return {
    repo: process.env.GITHUB_REPOSITORY!,
    controller: process.env.GITHUB_SHA!,
    source,
    runId: process.env.GITHUB_RUN_ID!,
    attempt: process.env.GITHUB_RUN_ATTEMPT!,
  }
}

function decode(family: Family, raw: unknown, identity: Identity, sdkId: string) {
  assert.ok(typeof raw === "string", "missing producer record")
  const result = assertPlainObject(parseStrictJson(raw), family, [...FIELDS, "sdkId", "inputs"])
  for (const field of FIELDS)
    assert.equal(result[field], identity[field], `wrong producer ${field}`)
  assert.equal(result.sdkId, sdkId, "mixed SDK artifacts")
  const inputs = result.inputs
  assert.ok(Array.isArray(inputs))
  const programs = CANONICAL_PROGRAMS[family]
  assert.equal(inputs.length, programs.length)
  return programs.map((id, index) => {
    const item = assertPlainObject(inputs[index], id, ["id", "bytes", "sha256"])
    assert.equal(item.id, id)
    return {
      id,
      bytes: assertPositiveSafeInt(item.bytes, "raw bytes"),
      sha256: assertLowerHex64(item.sha256, "raw sha256"),
    }
  })
}

// These records come from the trusted builders' local files, never the downloadable bundles.
export function producerApproval(identity: Identity, encoded: string, sdkId: string) {
  assert.match(sdkId, /^[1-9][0-9]*$/)
  const records = assertPlainObject(
    parseStrictJson(encoded),
    "producer outputs",
    CANDIDATE_FAMILIES,
  )
  const linked = CANDIDATE_FAMILIES.flatMap((family) =>
    decode(family, records[family], identity, sdkId),
  )
  return JSON.stringify({
    ...identity,
    linkedSha256: sha256Hex(Buffer.from(JSON.stringify(linked))),
  })
}

export async function measureLinks(family: Family) {
  const { rawRoutesForFamily } = await import("./build-family-specs.ts")
  const { LINKED_ARTIFACTS, resolveCanonicalCommandForRoute } =
    await import("../tools/linked-artifacts.ts")
  return rawRoutesForFamily(family).map(({ routeId, wasmPath }) => {
    const route = LINKED_ARTIFACTS.find((r) => r.id === routeId)
    assert.ok(route && route.packageName === family, "unexpected linked route")
    const id = resolveCanonicalCommandForRoute(route, wasmPath)
    const data = readFileSync(wasmPath)
    return { id, bytes: data.length, sha256: sha256Hex(data) }
  })
}

if (import.meta.main) {
  const family = CANDIDATE_FAMILIES.find((f) => f === process.env.FAMILY)
  assert.ok(family)
  const record = {
    ...currentAttempt(),
    sdkId: process.env.SDK_ID,
    inputs: await measureLinks(family),
  }
  appendFileSync(process.env.GITHUB_OUTPUT!, family + "=" + JSON.stringify(record) + "\n")
}
