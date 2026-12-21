import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BROWSER_ENGINES, FAMILY } from "../tools/release-schema.ts"
import { sha256Hex } from "../tools/runtime-bootstrap.ts"
import { familyArtifactName } from "./download-family-bundles.ts"
import {
  browserArtifactName,
  RELEASE_DOWNLOAD_RECEIPT_SCHEMA,
} from "./download-release-artifacts.ts"
import {
  CANDIDATE_FAMILIES,
  checkLinkedInputs,
  checkRunArtifacts,
} from "./verify-program-candidate.ts"

const run = { repo: "example/recipes", id: "21", attempt: "2" }
const source = "1".repeat(40)
const sha256 = "2".repeat(64)
const archive = { zipDigest: "sha256:" + sha256, zipBytes: 20 }
function fixture() {
  const families = CANDIDATE_FAMILIES.map((family, i) => ({
    ...archive,
    family,
    artifactId: i + 1,
    artifactName: familyArtifactName(family, source, run.id, run.attempt),
  }))
  const browsers = BROWSER_ENGINES.map((engine, i) => ({
    ...archive,
    engine,
    artifactId: families.length + i + 1,
    artifactName: browserArtifactName(engine, source, run.id, run.attempt),
  }))
  return {
    schema: RELEASE_DOWNLOAD_RECEIPT_SCHEMA,
    sha: source,
    repo: run.repo,
    runId: run.id,
    runAttempt: run.attempt,
    families,
    browsers,
  }
}

test("candidate receipt requires unique artifact IDs and this repository and attempt", async () => {
  const record = fixture()
  await checkRunArtifacts(record, source, run)
  await expect(checkRunArtifacts(record, source, { ...run, repo: "another/repo" })).rejects.toThrow(
    "wrong repository",
  )
  await expect(checkRunArtifacts(record, source, { ...run, attempt: "3" })).rejects.toThrow()
  record.browsers[0]!.artifactId = record.families[0]!.artifactId
  await expect(checkRunArtifacts(record, source, run)).rejects.toThrow("duplicate artifact ID")
})

test("a missing or malformed browser ZIP digest is rejected", async () => {
  const record = fixture()
  record.browsers[0]!.zipDigest = "sha256:short"
  await expect(checkRunArtifacts(record, source, run)).rejects.toThrow()
})

test("a different linked input cannot hide behind identical prepared output", () => {
  const root = mkdtempSync(join(tmpdir(), "candidate-pin-"))
  try {
    const dir = join(root, "bundles", FAMILY.RIPGREP, "public")
    mkdirSync(dir, { recursive: true })
    const programs = ["rg", "rg-threads"].map((id) => ({ id, derivation: id + "-program.json" }))
    const families = [{ name: FAMILY.RIPGREP, programs }]
    const input = { bytes: 42, sha256 }
    const output = { bytes: 33, sha256: "3".repeat(64) }
    const pin = sha256Hex(Buffer.from(JSON.stringify(programs.map(({ id }) => ({ id, ...input })))))
    for (const { derivation } of programs)
      writeFileSync(join(dir, derivation), JSON.stringify({ input, output }))
    expect(checkLinkedInputs(root, families, pin)).toBe(pin)
    writeFileSync(
      join(dir, "rg-threads-program.json"),
      JSON.stringify({ input: { ...input, sha256: "4".repeat(64) }, output }),
    )
    expect(() => checkLinkedInputs(root, families, pin)).toThrow("linked inputs differ")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
