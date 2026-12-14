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

function assertAllActionsPinned(relativePath: string): void {
  const externalUses = collectExternalUses(readRepoFile(relativePath))
  expect(externalUses.length).toBeGreaterThan(0)
  for (const actionRef of externalUses) {
    expect(PINNED_SHA_PATTERN.test(actionRef)).toBe(true)
  }
}

describe("CI workflow security and gate invariants", () => {
  test("pins every external GitHub Action by full 40-char commit SHA", () => {
    assertAllActionsPinned(".github/workflows/ci.yml")
    assertAllActionsPinned(".github/actions/setup-tools/action.yml")
    assertAllActionsPinned(".github/actions/program-sdk/action.yml")
    assertAllActionsPinned(".github/actions/rust-build-cache/action.yml")
    assertAllActionsPinned(".github/actions/program-optimizer/action.yml")
    assertAllActionsPinned(".github/actions/wasi-libc-cache/action.yml")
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

  test("runs pinned actionlint inside the quality gate invoked by CI tools", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as {
      readonly scripts: Readonly<Record<string, string>>
    }
    expect(pkg.scripts["lint:workflows"]).toBe("standards actionlint")
    expect(pkg.scripts.quality).toContain("bun run lint:workflows")
    const ci = readRepoFile(".github/workflows/ci.yml")
    expect(ci).toContain("run: bun run quality")
  })

  test("installs frozen dependencies without lifecycle scripts in setup-tools and caches only SDK archives", () => {
    const setupTools = readRepoFile(".github/actions/setup-tools/action.yml")
    expect(setupTools).toContain("bun install --frozen-lockfile --ignore-scripts")
    const programSdk = readRepoFile(".github/actions/program-sdk/action.yml")
    expect(programSdk).toContain("path: ${{ inputs.cache-dir }}/archives")
    expect(programSdk).toContain("--out-dir")
    const programOptimizer = readRepoFile(".github/actions/program-optimizer/action.yml")
    expect(programOptimizer).toContain("path: .waffle-cache/binaryen/archives")
    expect(programOptimizer).toContain("$RUNNER_TEMP/waffle-binaryen-bin")
    const ci = readRepoFile(".github/workflows/ci.yml")
    expect(ci).toContain("cargo check --locked -p waffle-process-consumer --target wasm32-wasip1")
  })
})
