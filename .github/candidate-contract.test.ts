import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

interface Step {
  name?: string
  run?: string
  env?: Record<string, string>
  uses?: string
  with?: Record<string, unknown>
}
interface Job {
  needs?: string | string[]
  env?: Record<string, string>
  steps: Step[]
}
const text = readFileSync(join(import.meta.dirname, "workflows/candidate-parent.yml"), "utf8")
const workflow = Bun.YAML.parse(text) as {
  on: Record<string, { inputs: Record<string, { required: boolean }> }>
  env: Record<string, string>
  permissions: Record<string, string>
  jobs: Record<string, Job>
}
const controller = "c".repeat(40)
const source = workflow.env.CANDIDATE_SOURCE!
const jobs = workflow.jobs

test("a request must name both full commits on protected main", () => {
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"])
  const request = workflow.on.workflow_dispatch!.inputs
  expect(Object.keys(request).toSorted()).toEqual(["controller-sha", "recipe-sha"])
  for (const input of Object.values(request)) {
    expect(input.required).toBe(true)
    expect(input).not.toHaveProperty("default")
  }
  expect(source).toMatch(/^[0-9a-f]{40}$/)
  const guard = jobs.pack!.steps[0]!
  expect(guard.env).toEqual({
    REQUESTED_CONTROLLER: "${{ inputs.controller-sha }}",
    REQUESTED_RECIPE: "${{ inputs.recipe-sha }}",
  })
  const valid = {
    GITHUB_WORKFLOW_REF:
      "waffle-computer/build-recipes/.github/workflows/candidate-parent.yml@refs/heads/main",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: "waffle-computer/build-recipes",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_WORKFLOW_SHA: controller,
    GITHUB_SHA: controller,
    CANDIDATE_SOURCE: source,
    REQUESTED_CONTROLLER: controller,
    REQUESTED_RECIPE: source,
  }
  const run = (overrides: Record<string, string>) =>
    execFileSync("bash", ["-c", guard.run!], { env: { ...valid, ...overrides } })
  run({})
  for (const field of Object.keys(valid)) expect(() => run({ [field]: "" })).toThrow()
  for (const event of ["push", "pull_request", "workflow_call", "repository_dispatch"])
    expect(() => run({ GITHUB_EVENT_NAME: event })).toThrow()
  expect(() => run({ GITHUB_REF_PROTECTED: "false" })).toThrow()
  expect(() => run({ REQUESTED_CONTROLLER: source })).toThrow()
  expect(() => run({ REQUESTED_RECIPE: controller })).toThrow()
  expect(() => run({ REQUESTED_RECIPE: "main" })).toThrow()
})

test("every job uses only the reviewed recipe checkout before running local code", () => {
  expect(Object.keys(jobs)).toEqual(["pack", "build-family", "browser", "attest", "verify"])
  expect(jobs["build-family"]!.needs).toBe("pack")
  expect(jobs.browser!.needs).toEqual(["pack", "build-family"])
  expect(jobs.attest!.needs).toEqual(["pack", "build-family", "browser"])
  expect(jobs.verify!.needs).toEqual(["pack", "attest"])
  expect(text).toContain('use-staged-cache: "false"')
  expect(text.match(/inputs\./g)).toHaveLength(2)
  for (const [name, job] of Object.entries(jobs)) {
    const index = name === "pack" ? 1 : 0
    const checkout = job.steps[index]!
    expect(checkout.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/)
    expect(checkout.with).toEqual({
      ref: "${{ env.CANDIDATE_SOURCE }}",
      "persist-credentials": false,
    })
    expect(job.steps[index + 1]!.run).toContain(
      'test "$(git rev-parse HEAD)" = "$CANDIDATE_SOURCE"',
    )
    expect(job.env?.CANDIDATE_SOURCE).toBeUndefined()
  }
})

test("build, smoke and recipe steps have no GitHub token or publication permission", () => {
  expect(workflow.permissions).toEqual({ contents: "read", actions: "read" })
  expect(text).not.toMatch(/secrets\.|id-token:|: write|environment:|--publish/)
  for (const job of Object.values(jobs)) {
    expect(job).not.toHaveProperty("permissions")
    expect(job.env?.GITHUB_TOKEN).toBeUndefined()
    for (const step of job.steps) {
      if (!step.env?.GITHUB_TOKEN) continue
      expect(step.run).toMatch(
        /bun scripts\/(candidate-downloads|download-family-bundles|candidate-attempt|download-release-artifacts)\.ts/,
      )
      expect(step.run).not.toMatch(/cargo |build-family|smoke|qualify-browser|install /)
    }
  }
})
