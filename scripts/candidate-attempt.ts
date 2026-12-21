import assert from "node:assert/strict"
import { appendFileSync, readFileSync } from "node:fs"
import {
  assertLowerHex40,
  assertLowerHex64,
  assertPlainObject,
  assertPositiveSafeInt,
  parseStrictJson,
} from "../tools/json-strict.ts"
import { BROWSER_ENGINES } from "../tools/release-schema.ts"
import { sha256Hex } from "../tools/runtime-bootstrap.ts"
import { CANDIDATE_FAMILIES } from "./verify-program-candidate.ts"
import pins from "../.github/candidate-sdk.json"

import { currentAttempt, producerApproval } from "./candidate-raw.ts"

const REPOSITORY = "waffle-computer/build-recipes"
const REQUIRED_JOBS = CANDIDATE_FAMILIES.map((family) => `Build (${family})`).concat(
  BROWSER_ENGINES.map((engine) => `Browser (${engine})`),
)
const APPROVAL_KEYS = ["repo", "controller", "source", "runId", "attempt", "linkedSha256"] as const
export interface Identity {
  readonly repo: string
  readonly controller: string
  readonly source: string
  readonly runId: string
  readonly attempt: string
}

export function approvedInputs(identity: Identity, raw: string) {
  assert.equal(identity.repo, REPOSITORY)
  assertLowerHex40(identity.controller, "controller")
  assertLowerHex40(identity.source, "source")
  assert.match(identity.runId, /^[1-9][0-9]*$/)
  assert.match(identity.attempt, /^[1-9][0-9]*$/)
  const approval = assertPlainObject(parseStrictJson(raw), "approval", APPROVAL_KEYS)
  for (const key of ["repo", "controller", "source", "runId", "attempt"] as const)
    assert.equal(approval[key], identity[key], `wrong approval ${key}`)
  return assertLowerHex64(approval.linkedSha256, "approved raw input digest")
}

interface Job {
  readonly name: string
  readonly id: number
  readonly run_id: number
  readonly run_attempt?: number
  readonly head_sha: string
  readonly status: string
  readonly conclusion: string | null
}
export function successfulJobs(identity: Identity, jobs: readonly Job[]) {
  const ids = new Set<number>()
  for (const name of REQUIRED_JOBS) {
    const matches = jobs.filter((job) => job.name === name)
    assert.equal(matches.length, 1, `Expected one job named ${name}`)
    const job = matches[0]!
    assert.equal(String(job.run_id), identity.runId)
    if (job.run_attempt !== undefined)
      assert.equal(String(job.run_attempt), identity.attempt, "wrong job attempt")
    assert.equal(job.head_sha, identity.controller)
    assert.equal(job.status, "completed")
    assert.equal(job.conclusion, "success", name)
    ids.add(assertPositiveSafeInt(job.id, "job ID"))
  }
  assert.equal(ids.size, REQUIRED_JOBS.length, "duplicate job ID")
  return Array.from(ids)
}

// The attempt-specific endpoint excludes successes retained from an earlier attempt.
export async function checkAttempt(
  identity: Identity,
  request: (url: string, options: RequestInit) => Promise<Response>,
) {
  const url = `https://api.github.com/repos/${REPOSITORY}/actions/runs/${identity.runId}/attempts/${identity.attempt}/jobs?per_page=100`
  const response = await request(url, {
    redirect: "error",
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
    },
  })
  assert.ok(response.ok, `Attempt jobs returned ${response.status}`)
  const body = (await response.json()) as { jobs: Job[]; total_count: number }
  assert.ok(Array.isArray(body.jobs))
  assert.equal(body.total_count, body.jobs.length, "incomplete attempt inventory")
  return successfulJobs(identity, body.jobs)
}

if (import.meta.main) {
  const identity = currentAttempt()
  const approval = producerApproval(identity, process.env.PRODUCER_OUTPUTS!, process.env.SDK_ID!)
  const linked = approvedInputs(identity, approval)
  assert.equal(sha256Hex(readFileSync("waffle-sdk.lock.json")), pins.sdkLock)
  const jobIds = await checkAttempt(identity, fetch)
  console.log(JSON.stringify({ ...identity, jobIds, sdkId: process.env.SDK_ID, linked }))
  appendFileSync(process.env.GITHUB_OUTPUT!, `linked=${linked}\nsdk=${pins.sdkLock}\n`)
}
