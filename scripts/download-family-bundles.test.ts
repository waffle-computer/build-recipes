import { describe, expect, test } from "bun:test"
import {
  familyArtifactName,
  parseCliArgs,
  selectAttemptFamilyArtifacts,
  type GitHubArtifact,
} from "./download-family-bundles.ts"

const SAMPLE_SHA = "1".repeat(40)

function makeArtifact(id: number, name: string, expired = false): GitHubArtifact {
  return {
    id,
    name,
    expired,
    archive_download_url: `https://api.github.com/repos/waffle-computer/build-recipes/actions/artifacts/${id}/zip`,
  }
}

describe("download-family-bundles CLI and attempt selection", () => {
  test("parses valid CLI arguments and rejects duplicates or invalid fields", () => {
    const parsed = parseCliArgs(
      [
        "--repo",
        "waffle-computer/build-recipes",
        "--run-id",
        "12345",
        "--run-attempt",
        "2",
        "--sha",
        SAMPLE_SHA,
        "--families",
        "awk,grep,tar",
        "--dest",
        "/tmp/bundles",
      ],
      {},
    )
    expect(parsed.families).toEqual(["awk", "grep", "tar"])
    expect(parsed.runId).toBe("12345")
    expect(parsed.runAttempt).toBe("2")

    expect(() =>
      parseCliArgs(
        [
          "--repo",
          "waffle-computer/build-recipes",
          "--run-id",
          "12345",
          "--run-attempt",
          "1",
          "--sha",
          SAMPLE_SHA,
          "--families",
          "awk,awk",
          "--dest",
          "/tmp/bundles",
        ],
        {},
      ),
    ).toThrow(/Duplicate family/)

    expect(() =>
      parseCliArgs(
        [
          "--repo",
          "waffle-computer/build-recipes",
          "--run-id",
          "12345",
          "--run-attempt",
          "1",
          "--sha",
          "not-a-sha",
          "--families",
          "awk",
          "--dest",
          "/tmp/bundles",
        ],
        {},
      ),
    ).toThrow(/Invalid --sha/)
  })

  test("selects exact current-attempt artifacts even when earlier attempt artifacts exist from Re-run all jobs", () => {
    const artifacts: GitHubArtifact[] = [
      makeArtifact(1, familyArtifactName("awk", SAMPLE_SHA, "500", "1")),
      makeArtifact(2, familyArtifactName("grep", SAMPLE_SHA, "500", "1")),
      makeArtifact(3, familyArtifactName("awk", SAMPLE_SHA, "500", "2")),
      makeArtifact(4, familyArtifactName("grep", SAMPLE_SHA, "500", "2")),
      makeArtifact(5, "browser-qualification-chromium"),
    ]
    const selected = selectAttemptFamilyArtifacts(artifacts, {
      families: ["awk", "grep"],
      sha: SAMPLE_SHA,
      runId: "500",
      runAttempt: "2",
    })
    expect(selected.map((entry) => [entry.family, entry.artifact.id])).toEqual([
      ["awk", 3],
      ["grep", 4],
    ])
  })

  test("rejects partial Re-run failed jobs missing a family in the current attempt", () => {
    const artifacts: GitHubArtifact[] = [
      makeArtifact(1, familyArtifactName("awk", SAMPLE_SHA, "500", "1")),
      makeArtifact(2, familyArtifactName("grep", SAMPLE_SHA, "500", "1")),
      makeArtifact(3, familyArtifactName("awk", SAMPLE_SHA, "500", "2")),
    ]
    expect(() =>
      selectAttemptFamilyArtifacts(artifacts, {
        families: ["awk", "grep"],
        sha: SAMPLE_SHA,
        runId: "500",
        runAttempt: "2",
      }),
    ).toThrow(/Partial 'Re-run failed jobs'/)
  })

  test("rejects unexpected same-attempt family artifacts, duplicate names, and expired artifacts", () => {
    expect(() =>
      selectAttemptFamilyArtifacts(
        [
          makeArtifact(1, familyArtifactName("awk", SAMPLE_SHA, "500", "2")),
          makeArtifact(2, familyArtifactName("tar", SAMPLE_SHA, "500", "2")),
        ],
        { families: ["awk"], sha: SAMPLE_SHA, runId: "500", runAttempt: "2" },
      ),
    ).toThrow(/unexpected family artifacts/)

    expect(() =>
      selectAttemptFamilyArtifacts(
        [
          makeArtifact(1, familyArtifactName("awk", SAMPLE_SHA, "500", "2")),
          makeArtifact(2, familyArtifactName("awk", SAMPLE_SHA, "500", "2")),
        ],
        { families: ["awk"], sha: SAMPLE_SHA, runId: "500", runAttempt: "2" },
      ),
    ).toThrow(/Expected exactly 1/)

    expect(() =>
      selectAttemptFamilyArtifacts(
        [makeArtifact(1, familyArtifactName("awk", SAMPLE_SHA, "500", "2"), true)],
        { families: ["awk"], sha: SAMPLE_SHA, runId: "500", runAttempt: "2" },
      ),
    ).toThrow(/expired/)
  })
})
