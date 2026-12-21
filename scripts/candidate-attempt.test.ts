import { test, expect } from "bun:test"
import { readFileSync } from "node:fs"
import { approvedInputs, checkAttempt, successfulJobs } from "./candidate-attempt.ts"
import pins from "../.github/candidate-sdk.json"
import { readCommittedSdkLock, sha256Hex } from "../tools/runtime-bootstrap.ts"

const identity = {
  controller: "c".repeat(40),
  repo: "waffle-computer/build-recipes",
  source: "b".repeat(40),
  runId: "57",
  attempt: "2",
}
const required = [
  "Build (git-wasi)",
  "Build (jq)",
  "Build (python)",
  "Build (ripgrep)",
  "Build (tar)",
  "Browser (chromium)",
  "Browser (firefox)",
  "Browser (webkit)",
]
const jobs = required.map((name, i) => ({
  name,
  id: i + 1,
  run_id: 57,
  head_sha: identity.controller,
  status: "completed",
  conclusion: "success",
}))

test("read the current attempt and require all eight results", async () => {
  const ids = await checkAttempt(identity, async (url) => {
    expect(url).toBe(
      "https://api.github.com/repos/waffle-computer/build-recipes/actions/runs/57/attempts/2/jobs?per_page=100",
    )
    return Response.json({ total_count: jobs.length, jobs })
  })
  expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  await expect(
    checkAttempt(identity, async () => Response.json({ total_count: 9, jobs })),
  ).rejects.toThrow(/incomplete/)
  for (const row of jobs) {
    const others = jobs.filter((j) => j !== row)
    expect(() => successfulJobs(identity, others)).toThrow()
    expect(() => successfulJobs(identity, jobs.concat(row))).toThrow()
    for (const drift of [
      { head_sha: identity.source },
      { run_attempt: 1 },
      { run_id: 58 },
      { status: "queued" },
      { conclusion: "skipped" },
      { conclusion: "failure" },
    ]) {
      expect(() => successfulJobs(identity, others.concat({ ...row, ...drift }))).toThrow()
    }
  }
  expect(() =>
    successfulJobs(
      identity,
      jobs.map((row) => ({ ...row, id: 1 })),
    ),
  ).toThrow(/duplicate/)
})

test("raw digests can vary between attempts but approval cannot cross attempts", () => {
  const approved = { ...identity, linkedSha256: "1".repeat(64) }
  expect(approvedInputs(identity, JSON.stringify(approved))).toEqual(approved.linkedSha256)
  const next = { ...identity, attempt: "3" }
  expect(() => approvedInputs(next, JSON.stringify(approved))).toThrow(/attempt/)
  const fresh = { ...next, linkedSha256: "2".repeat(64) }
  expect(approvedInputs(next, JSON.stringify(fresh))).toEqual(fresh.linkedSha256)
  for (const drift of [
    { source: "a".repeat(40) },
    { repo: "wrong/repo" },
    { runId: "1" },
    { linkedSha256: "short" },
    { fallback: true },
  ]) {
    expect(() => approvedInputs(identity, JSON.stringify({ ...approved, ...drift }))).toThrow()
  }
})

test("private source pins match the reviewed SDK", () => {
  expect(pins.kernel).toEqual(readCommittedSdkLock(process.cwd()).runtime.kernelCommit)
  expect(pins.sdkLock).toBe(sha256Hex(readFileSync("waffle-sdk.lock.json")))
})
