import { test, expect } from "bun:test"
import { CANONICAL_PROGRAMS } from "../tools/release-schema.ts"
import { sha256Hex } from "../tools/runtime-bootstrap.ts"
import { CANDIDATE_FAMILIES } from "./verify-program-candidate.ts"
import { producerApproval } from "./candidate-raw.ts"
import { sdkArtifact } from "./candidate-artifact.ts"
import { approvedInputs } from "./candidate-attempt.ts"
import { prefetch, KERNEL_ASSETS } from "./candidate-downloads.ts"

const identity = {
  controller: "c".repeat(40),
  repo: "waffle-computer/build-recipes",
  source: "a".repeat(40),
  runId: "55",
  attempt: "3",
}
const sdk = "111"
const records = CANDIDATE_FAMILIES.map(
  (family) =>
    [
      family,
      JSON.stringify({
        ...identity,
        sdkId: sdk,
        inputs: CANONICAL_PROGRAMS[family].map((id) => ({
          id,
          bytes: 10,
          sha256: sha256Hex(Buffer.from(id)),
        })),
      }),
    ] as const,
)
const outputs: Record<string, string> = Object.fromEntries(records)
const approve = (result: Record<string, string>) =>
  approvedInputs(identity, producerApproval(identity, JSON.stringify(result), sdk))
test("producer records bind every raw command, SDK, source, run and attempt", () => {
  const digest = approve(outputs)
  for (const [family, record] of records) {
    const missing = Object.fromEntries(records.filter(([name]) => name !== family))
    expect(() => approve(missing)).toThrow()
    for (const bad of [
      { controller: "f".repeat(40) },
      { attempt: "1" },
      { runId: "44" },
      { sdkId: "112" },
      { repo: "other/repo" },
      { source: "b".repeat(40) },
      { inputs: [] },
    ]) {
      expect(() =>
        approve({ ...outputs, [family]: JSON.stringify({ ...JSON.parse(record), ...bad }) }),
      ).toThrow()
    }
  }
  const rg = JSON.parse(outputs.ripgrep!)
  rg.inputs[1].sha256 = "f".repeat(64)
  expect(approve({ ...outputs, ripgrep: JSON.stringify(rg) })).not.toBe(digest)
  rg.inputs.pop()
  expect(() => approve({ ...outputs, ripgrep: JSON.stringify(rg) })).toThrow()
})
test("require the single unexpired SDK artifact by id and attempt", () => {
  const artifact = {
    id: 111,
    name: `candidate-sdk-${identity.source}-55-3`,
    digest: "sha256:" + "2".repeat(64),
    expired: false,
    archive_download_url: "fixture",
  }
  expect(sdkArtifact(identity, 111, [artifact])).toEqual(artifact)
  for (const bad of [
    [],
    [artifact, artifact],
    [{ ...artifact, expired: true }],
    [{ ...artifact, id: 222 }],
    [{ ...artifact, name: artifact.name + "-previous" }],
  ]) {
    expect(() => sdkArtifact(identity, 111, bad)).toThrow()
  }
  expect(() => sdkArtifact({ ...identity, attempt: "4" }, 111, [artifact])).toThrow()
})
test("an unsuccessful or wrong download fails before the next consumer", async () => {
  const assets = KERNEL_ASSETS.map(({ url }) => ({
    url,
    sha256: sha256Hex(Buffer.from("fixture")),
  }))
  for (const response of [new Response("wrong bytes"), new Response("fixture", { status: 404 })]) {
    let count = 0
    await expect(
      prefetch(assets, async () => {
        count++
        return response
      }),
    ).rejects.toThrow()
    expect(count).toBe(1)
  }
  await prefetch(assets, async () => new Response("fixture"))
})
