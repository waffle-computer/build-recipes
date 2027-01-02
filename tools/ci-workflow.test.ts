import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { UPSTREAM_ARCHIVE_FAMILIES } from "./offline/upstream-archives.ts"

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

function listWorkflowAndActionFiles(): string[] {
  const workflowFiles = readdirSync(resolve(REPO_ROOT, ".github/workflows"))
    .filter((entry) => entry.endsWith(".yml") || entry.endsWith(".yaml"))
    .toSorted()
    .map((entry) => `.github/workflows/${entry}`)
  const actionDirs = readdirSync(resolve(REPO_ROOT, ".github/actions")).toSorted()
  const actionFiles = actionDirs.map((dir) => `.github/actions/${dir}/action.yml`)
  return workflowFiles.concat(actionFiles)
}

function countAndAssertPinnedActions(relativePath: string): number {
  const externalUses = collectExternalUses(readRepoFile(relativePath))
  for (const actionRef of externalUses) {
    expect(PINNED_SHA_PATTERN.test(actionRef)).toBe(true)
  }
  return externalUses.length
}

describe("CI workflow security and gate invariants", () => {
  test("pins every external GitHub Action by full 40-char commit SHA across all workflows and actions", () => {
    const files = listWorkflowAndActionFiles()
    expect(files.length).toBeGreaterThanOrEqual(8)
    let totalExternalUses = 0
    for (const relativePath of files) {
      totalExternalUses += countAndAssertPinnedActions(relativePath)
    }
    expect(totalExternalUses).toBeGreaterThan(0)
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

  test("installs frozen dependencies without lifecycle scripts and caches only digest-checked archives", () => {
    const setupTools = readRepoFile(".github/actions/setup-tools/action.yml")
    expect(setupTools).toContain("bun install --frozen-lockfile --ignore-scripts")

    const programSdk = readRepoFile(".github/actions/program-sdk/action.yml")
    expect(programSdk).toContain("path: ${{ inputs.cache-dir }}/archives")
    expect(programSdk).toContain("--out-dir")

    const programOptimizer = readRepoFile(".github/actions/program-optimizer/action.yml")
    expect(programOptimizer).toContain("path: .waffle-cache/binaryen/archives")
    expect(programOptimizer).toContain("GITHUB_TOKEN: ${{ github.token }}")
    expect(programOptimizer).toContain("$RUNNER_TEMP/waffle-binaryen-bin")

    expect(programSdk).toContain("--download-only")
    expect(programSdk).toContain("--offline")
    const sdkVerifyStepStart = programSdk.indexOf(
      "- name: Verify runtime tarball and extract pinned Wafflify CLI",
    )
    expect(sdkVerifyStepStart).toBeGreaterThan(0)
    expect(programSdk.slice(sdkVerifyStepStart)).not.toContain("GITHUB_TOKEN")

    const wasiLibc = readRepoFile(".github/actions/wasi-libc-cache/action.yml")
    expect(wasiLibc).toContain("path: .waffle-cache/wasi-libc/archives")
    expect(wasiLibc).not.toContain("path: .build/wasi-libc")
    expect(wasiLibc).not.toContain("wasi-libc-archive-${{ inputs.target }}")
    expect(wasiLibc).toContain("steps.cache-key.outputs.target_key")
    expect(wasiLibc).toContain("--download-only")
    expect(wasiLibc).toContain("--extract")
    // C++ companions share the digest-checked path; only the download step sees a token.
    expect(wasiLibc).toContain('target_key="$target_key-cxx"')
    expect(wasiLibc).toContain('provision_flags="--cxx"')
    const wasiExtractStart = wasiLibc.indexOf("- name: Verify wasi-libc archive digest")
    expect(wasiExtractStart).toBeGreaterThan(0)
    expect(wasiLibc.slice(wasiExtractStart)).not.toContain("GITHUB_TOKEN")

    for (const tool of ["wasi-sdk", "python-driver"]) {
      const action = readRepoFile(`.github/actions/${tool}/action.yml`)
      expect(action).toContain(`path: .waffle-cache/${tool}/archives`)
      const digest = /SHA256: ([0-9a-f]{64})/.exec(action)?.[1]
      expect(action).toMatch(new RegExp(`key: .*-${digest}$`, "m"))
    }

    const buildFamily = readRepoFile(".github/actions/build-family/action.yml")
    expect(buildFamily).toContain("uses: ./.github/actions/wasi-sdk")
    expect(buildFamily).toContain("uses: ./.github/actions/python-driver")
    expect(buildFamily).toContain(
      "target: ${{ inputs.family == 'btop' && 'wasm32-wasip1-threads' ||",
    )
    // xan is a program with threads, and its tests compile helpers without.
    expect(buildFamily).toContain(
      "inputs.family == 'xan') && 'wasm32-wasip1,wasm32-wasip1-threads'",
    )
    expect(buildFamily).toContain("cxx: ${{ (inputs.family == 'btop'")
    expect(buildFamily).toContain("scripts/download-upstream-archives.ts")
    const archiveKeyStart = buildFamily.indexOf(
      "- name: Compute upstream release archive cache key",
    )
    expect(archiveKeyStart).toBeGreaterThan(0)
    const archiveKeyStep = buildFamily.slice(
      archiveKeyStart,
      buildFamily.indexOf("- name: Restore digest-checked upstream release archive cache"),
    )
    for (const family of UPSTREAM_ARCHIVE_FAMILIES) {
      expect(archiveKeyStep).toContain(`inputs.family == '${family}'`)
    }
    expect(buildFamily).toContain("key: ${{ steps.upstream-archives.outputs.key }}")
    expect(buildFamily).toContain("--prepare-only")
    expect(buildFamily).toContain("--staged-cache-dir")
    expect(buildFamily).toContain("steps.staged-key.outputs.key")
    expect(buildFamily).not.toContain("restore-keys:")
    const prepareStepStart = buildFamily.indexOf("- name: Prepare pinned upstream sources")
    expect(prepareStepStart).toBeGreaterThan(0)
    const mesonStepStart = buildFamily.indexOf("- name: Provision Wink Meson host environment")
    expect(mesonStepStart).toBeGreaterThan(0)
    expect(mesonStepStart).toBeLessThan(prepareStepStart)
    const mesonStep = buildFamily.slice(mesonStepStart, prepareStepStart)
    expect(mesonStep).toContain("if: inputs.family == 'blender'")
    expect(mesonStep).toContain("bun packages/wink/scripts/build-wink.ts --provision-meson-venv")
    expect(mesonStep).not.toContain("WAFFLE_UPSTREAM_ARCHIVE_DIR")
    expect(mesonStep).not.toContain("GITHUB_TOKEN")
    expect(buildFamily.slice(prepareStepStart)).not.toContain("GITHUB_TOKEN")

    const ci = readRepoFile(".github/workflows/ci.yml")
    expect(ci).toContain("max-parallel: 6")
    expect(ci).toContain("actions: read")
    expect(ci).toContain("--download-receipt")
    expect(ci).toContain("--download-all --archive-dir .waffle-cache/sdk/archives")
    const toolsJobStart = ci.indexOf("  tools:")
    const toolsTestStart = ci.indexOf("- name: Run tool, ABI, and SDK tests")
    const rustGuestsStart = ci.indexOf("  rust-guests:")
    const codexStart = ci.indexOf("- name: Check Codex sources")
    const codexCache = ci.slice(toolsTestStart, codexStart)
    const codexChecks = ci.slice(codexStart, ci.indexOf("- name:", codexStart + 1))
    expect(codexChecks).toContain("if: needs.plan.outputs.has_codex_checks == 'true'")
    expect(codexChecks).toContain("bun run --cwd packages/codex test:browser")
    expect(codexCache).toContain("path: packages/codex/.build/archives")
    expect(codexCache).toContain(
      "upstream-archives-codex-${{ hashFiles('packages/codex/sources.lock.json') }}",
    )
    expect(toolsJobStart).toBeGreaterThan(0)
    expect(toolsTestStart).toBeGreaterThan(toolsJobStart)
    expect(rustGuestsStart).toBeGreaterThan(toolsTestStart)
    expect(ci.slice(toolsJobStart, toolsTestStart)).toContain("dtolnay/rust-toolchain@")
    expect(ci.slice(toolsTestStart, rustGuestsStart)).not.toContain("GITHUB_TOKEN")
    // The GPU stack job builds C++ (Wink, Tint) from the cached, digest-checked C++ sysroot.
    expect(ci.slice(toolsTestStart, rustGuestsStart)).toContain('cxx: "true"')
    const gpuStack = ci.slice(ci.indexOf("  webgpu-sdk:"), rustGuestsStart)
    // Saved before the first build, so a later failure cannot lose the downloads.
    const copyGpuArchives =
      "download-upstream-archives.ts gpu-stack \\\n            --out-dir .waffle-cache/upstream-archives/gpu-stack \\\n            --reuse-dir .waffle-cache/upstream-archives/blender"
    const restoreOnMiss =
      "if: steps.gpu-archive-cache.outputs.cache-hit != 'true'\n        uses: actions/cache/restore@"
    const gpuArchiveSteps = [
      "download-upstream-archives.ts gpu-stack --cache-key",
      "id: gpu-archive-cache",
      restoreOnMiss,
      copyGpuArchives,
      "if: steps.gpu-archive-cache.outputs.cache-hit != 'true'\n        uses: actions/cache/save@",
      "- name: Build libwaffle-webgpu.a",
    ].map((step) => gpuStack.indexOf(step))
    expect(gpuArchiveSteps.at(0)).toBeGreaterThan(0)
    expect(gpuArchiveSteps).toEqual(gpuArchiveSteps.toSorted((left, right) => left - right))
    // The saved folder holds the pinned archives and nothing from older pins.
    expect(gpuStack).not.toContain("restore-keys: upstream-archives-gpu-stack")
    const blender = readRepoFile(".github/workflows/blender.yml")
    expect(blender).toContain("key: ${{ steps.keys.outputs.gpu_archives }}")
    expect(blender.indexOf(copyGpuArchives)).toBeGreaterThan(0)
    expect(blender.indexOf(copyGpuArchives)).toBeLessThan(blender.indexOf("cli.ts install"))
    expect(ci).toContain('check_job "build-family" "$HAS_FAMILIES" "$BUILD_FAMILY_RESULT"')
    expect(ci).toContain('check_job "blender" "$HAS_BLENDER" "$BLENDER_RESULT"')
    expect(ci).toContain('check_job "browser" "$HAS_BROWSER" "$BROWSER_RESULT"')
    expect(ci).toContain('check_job "static-libs" "$HAS_STATIC_LIBS" "$STATIC_LIBS_RESULT"')
    const staticLibsStart = ci.indexOf("  static-libs:")
    const staticLibs = ci.slice(staticLibsStart, ci.indexOf("  build-family:"))
    expect(staticLibsStart).toBeGreaterThan(0)
    expect(staticLibs).toContain("download-upstream-archives.ts static-libs --cache-key")
    expect(staticLibs).toContain("key: ${{ steps.upstream-archives.outputs.key }}")
    expect(staticLibs).toContain("download-upstream-archives.ts static-libs --out-dir")
    expect(staticLibs).toContain("to fail closed")
    expect(staticLibs).toContain(
      "key: static-libs-${{ matrix.group }}-${{ steps.store-key.outputs.key }}",
    )
    expect(staticLibs).toContain("cli.ts prune --group")
    // Through run-gate, so a Bun 1.4.4 allocator crash repeats one library's tests once.
    expect(staticLibs).toContain('run: bun scripts/test-static-libs.ts "$GROUP"')
    const staticBuild = staticLibs.indexOf("- name: Build static libraries from pinned archives")
    expect(staticBuild).toBeGreaterThan(0)
    expect(staticLibs.slice(staticBuild)).not.toContain("GITHUB_TOKEN")
  })

  test("enforces program-release.yml unprivileged assemble, isolated publish environment, cold builds, and secret scoping", () => {
    const release = readRepoFile(".github/workflows/program-release.yml")
    expect(release).toContain("workflow_dispatch:")
    expect(release).toContain("permissions:\n  contents: read")
    expect(release).toContain("cancel-in-progress: false")
    expect(release).toContain('use-staged-cache: "false"')
    expect(release).toContain("--require-dispatch-checkout")
    expect(release).toContain("--source-commit")
    expect(release).toContain("source-sha: ${{ needs.preflight.outputs.source_commit }}")
    const buildFamily = readRepoFile(".github/actions/build-family/action.yml")
    expect(buildFamily).toContain("WAFFLE_PROOF_COMMIT: ${{ inputs.source-sha }}")
    expect(release).toContain("release-tag: ${{ needs.preflight.outputs.tag }}")
    expect(release).not.toContain("pull_request_target")

    const preflightStart = release.indexOf("\n  preflight:\n")
    const buildFamilyStart = release.indexOf("\n  build-family:\n")
    const browserQualifyStart = release.indexOf("\n  browser-qualify:\n")
    const assembleStart = release.indexOf("\n  assemble:\n")
    const publishStart = release.indexOf("\n  publish:\n")
    expect(preflightStart).toBeGreaterThan(0)
    expect(buildFamilyStart).toBeGreaterThan(preflightStart)
    expect(browserQualifyStart).toBeGreaterThan(buildFamilyStart)
    expect(assembleStart).toBeGreaterThan(buildFamilyStart)
    expect(publishStart).toBeGreaterThan(assembleStart)

    const buildFamilySection = release.slice(buildFamilyStart, browserQualifyStart)
    expect(buildFamilySection).toContain(
      "timeout-minutes: ${{ matrix.family == 'blender' && 350 || 35 }}",
    )

    // Stage 1 preflight must check out dispatch revision first (not untrusted tag code).
    const preflightSection = release.slice(preflightStart, buildFamilyStart)
    expect(preflightSection).toContain("ref: ${{ github.sha }}")
    expect(preflightSection).not.toContain("ref: refs/tags/")

    // Stage 4 assemble must check out frozen commit, have zero environment binding, and zero R2 credentials.
    const assembleSection = release.slice(assembleStart, publishStart)
    expect(assembleSection).toContain("ref: ${{ needs.preflight.outputs.source_commit }}")
    expect(assembleSection).not.toContain("ref: refs/tags/")
    expect(assembleSection).not.toContain("environment:")
    expect(assembleSection).not.toContain("R2_ACCOUNT_ID")
    expect(assembleSection).not.toContain("R2_ACCESS_KEY_ID")
    expect(assembleSection).not.toContain("R2_SECRET_ACCESS_KEY")
    expect(assembleSection).toContain("scripts/program-release.ts")
    expect(assembleSection).toContain("--expected-source-commit")
    expect(assembleSection).toContain("--expected-sdk-lock-sha256")
    expect(assembleSection).toContain("catalog_sha256:")
    expect(assembleSection).toContain("assembled_artifact_id:")

    // Stage 5 publish must gate on inputs.publish, bind program-registry-publish, recheck tag,
    // and scope R2 credentials strictly to publish-program-registry.ts (never to anonymous readback).
    const publishSection = release.slice(publishStart)
    expect(publishSection).toContain("if: inputs.publish")
    expect(publishSection).toContain("environment: program-registry-publish")
    expect(publishSection).toContain("git ls-remote origin")
    const uploadStepStart = publishSection.indexOf(
      "- name: Publish immutable release objects to R2",
    )
    const readbackStepStart = publishSection.indexOf(
      "- name: Verify anonymous public live delivery readback",
    )
    expect(uploadStepStart).toBeGreaterThan(0)
    expect(readbackStepStart).toBeGreaterThan(uploadStepStart)
    expect(publishSection.slice(0, uploadStepStart)).not.toContain("secrets.R2_")
    expect(publishSection.slice(uploadStepStart, readbackStepStart)).toContain(
      "scripts/publish-program-registry.ts",
    )
    expect(publishSection.slice(readbackStepStart)).toContain("scripts/program-registry-fixture.ts")
    expect(publishSection.slice(readbackStepStart)).not.toContain("secrets.R2_")
  })
})
