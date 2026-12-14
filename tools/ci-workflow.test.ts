import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const EXTERNAL_USES_PATTERN = /^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm
const PINNED_SHA_PATTERN = /^[^/]+\/[^@]+@[0-9a-f]{40}$/

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(REPO_ROOT, relativePath), "utf8")
}

function collectExternalUses(yamlText: string): string[] {
  const uses: string[] = []
  for (const match of yamlText.matchAll(EXTERNAL_USES_PATTERN)) {
    const target = match[1]
    if (!target || target.startsWith("./")) continue
    uses.push(target)
  }
  return uses
}

describe("CI workflow security and gate invariants", () => {
  test("pins every external GitHub Action by full 40-char commit SHA", () => {
    const files = [".github/workflows/ci.yml", ".github/actions/setup-tools/action.yml"]
    for (const file of files) {
      const content = readRepoFile(file)
      const externalUses = collectExternalUses(content)
      expect(externalUses.length).toBeGreaterThan(0)
      for (const actionRef of externalUses) {
        expect(PINNED_SHA_PATTERN.test(actionRef)).toBe(true)
      }
    }
  })

  test("enforces read-only permissions, no persisted credentials, and safe gate evaluation", () => {
    const ci = readRepoFile(".github/workflows/ci.yml")
    expect(ci).toContain("permissions:\n  contents: read")
    expect(ci).not.toContain("pull_request_target")
    expect(ci).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}")
    expect(ci).toContain("persist-credentials: false")
    expect(ci).toContain("if: always()")
    expect(ci).toContain('if [[ "$PLAN_RESULT" != "success" ]]; then')
  })

  test("installs frozen dependencies without lifecycle scripts in setup-tools", () => {
    const setupTools = readRepoFile(".github/actions/setup-tools/action.yml")
    expect(setupTools).toContain("bun install --frozen-lockfile --ignore-scripts")
  })
})
