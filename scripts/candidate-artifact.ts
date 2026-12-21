import assert from "node:assert/strict"
import { join } from "node:path"
import { assertLowerHex40, assertPositiveSafeInt } from "../tools/json-strict.ts"
import {
  listAllRunArtifacts,
  downloadAndExtractSingleArtifact,
  type GitHubArtifact,
} from "./download-family-bundles.ts"
import { currentAttempt } from "./candidate-raw.ts"
import { type Identity } from "./candidate-attempt.ts"

export function sdkArtifact(
  attempt: Identity,
  artifactId: number,
  items: readonly GitHubArtifact[],
) {
  assertLowerHex40(attempt.source, "recipe source")
  assertPositiveSafeInt(artifactId, "SDK artifact ID")
  const name = `candidate-sdk-${attempt.source}-${attempt.runId}-${attempt.attempt}`
  const sdks = items.filter((i) => i.name.startsWith("candidate-sdk-"))
  assert.equal(sdks.length, 1, "expected a single SDK artifact in this run")
  const item = sdks[0]!
  assert.equal(item.name, name, "wrong SDK attempt")
  assert.equal(item.id, artifactId, "wrong SDK artifact ID")
  assert.equal(item.expired, false, "expired SDK artifact")
  return item
}

if (import.meta.main) {
  const identity = currentAttempt()
  const { GITHUB_TOKEN: token, RUNNER_TEMP: tmp } = process.env
  assert.ok(token && tmp)
  const items = await listAllRunArtifacts(identity.repo, identity.runId, token)
  const item = sdkArtifact(identity, Number(process.env.SDK_ID), items)
  const result = await downloadAndExtractSingleArtifact(item, token, join(tmp, "candidate-sdk"))
  console.log(JSON.stringify(result))
}
