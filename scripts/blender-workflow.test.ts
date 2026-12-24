import { YAML } from "bun"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const OBJECTS_FOLDER = ".waffle-cache/blender-ccache"

type Step = {
  readonly if?: string
  readonly run?: string
  readonly uses?: string
  readonly with?: { readonly path?: string }
}

const workflow = YAML.parse(
  readFileSync(resolve(import.meta.dirname, "../.github/workflows/blender.yml"), "utf8"),
) as { readonly jobs: { readonly blender: { readonly steps: readonly Step[] } } }
const steps = workflow.jobs.blender.steps

test("only main saves Blender's compiled objects, before a test can fail", () => {
  const cached = steps.filter((step) => step.with?.path === OBJECTS_FOLDER)
  const restores = cached.filter((step) => step.uses?.startsWith("actions/cache/restore@"))
  const saves = cached.filter((step) => !restores.includes(step))
  expect(restores).toHaveLength(1)
  expect(restores[0]?.if).toBeUndefined()
  expect(saves).toHaveLength(1)
  expect(saves[0]?.uses).toStartWith("actions/cache/save@")
  expect(saves[0]?.if).toContain("github.ref == 'refs/heads/main'")

  const build = steps.findIndex((step) => step.run?.includes("cli.ts install"))
  const evict = steps.findIndex((step) => step.run?.includes("--evict-older-than"))
  const save = steps.findIndex((step) => saves.includes(step))
  const firstTest = steps.findIndex((step) => step.run?.includes("test:limits"))
  expect(build).toBeGreaterThan(-1)
  expect(evict).toBeGreaterThan(build)
  expect(save).toBeGreaterThan(evict)
  expect(firstTest).toBeGreaterThan(save)
})
