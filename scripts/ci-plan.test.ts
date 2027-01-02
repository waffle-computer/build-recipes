import { YAML } from "bun"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import {
  BROWSER_ENGINES,
  CANONICAL_FAMILIES,
  FAMILY,
  GUEST_CRATES,
  PYTHON_STDLIB_PAYLOAD,
} from "../tools/release-schema.ts"
import { parseReleaseFamiliesSelection } from "./program-release-preflight.ts"
import { SEPARATE_LIBRARY_TESTS } from "./separate-library-tests.ts"
import {
  STATIC_LIBRARY_GROUP,
  STATIC_LIBRARY_GROUPS,
  type StaticLibraryGroup,
} from "../tools/static-libraries.ts"
import {
  CI_CONCURRENCY_BUDGET,
  CI_EVENTS,
  ONBOARDED_FAMILIES,
  ONBOARDED_GUEST_CRATES,
  SELECTION_REASONS,
  formatGithubOutputs,
  parseGitNameStatusZ,
  planCiMatrix,
  type SelectionReason,
} from "./ci-plan.ts"

const FULL_OPTIONS = {
  onboardedFamilies: CANONICAL_FAMILIES,
  onboardedGuestCrates: GUEST_CRATES,
} as const

describe("ci-plan matrix selection", () => {
  test("onboards both guest crates and all canonical WASI program families", () => {
    expect(ONBOARDED_FAMILIES).toEqual([...CANONICAL_FAMILIES])
    expect(ONBOARDED_GUEST_CRATES).toEqual([...GUEST_CRATES])
    const plan = planCiMatrix({
      eventName: CI_EVENTS.push,
      changedFiles: null,
    })
    expect(plan.families.family).toEqual([...CANONICAL_FAMILIES])
    expect(plan.rust_guests.guest).toEqual([...GUEST_CRATES])
    expect(plan.browser.engine).toEqual([...BROWSER_ENGINES])
    expect(plan.has_families).toBe(true)
    expect(plan.has_rust_guests).toBe(true)
    expect(plan.has_browser).toBe(true)
    expect(plan.has_tools).toBe(true)
    expect(plan.has_webgpu_sdk).toBe(true)
    expect(plan.static_libs.group).toEqual(
      Object.keys(STATIC_LIBRARY_GROUPS) as StaticLibraryGroup[],
    )
    expect(plan.has_static_libs).toBe(true)
    expect(plan.has_wink).toBe(true)
  })

  test("a Codex-only pull request runs its checks in tools without scheduling builds", () => {
    const plan = planCiMatrix({
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["./packages/codex/patches/threads.patch", "packages/codex/tests/guest.ts"],
    })
    expect(plan.selection_reason).toBe(SELECTION_REASONS.scopedCodex)
    expect(plan.has_tools).toBe(true)
    expect(formatGithubOutputs(plan)).toContain("has_codex_checks=true\n")
    expect(plan.has_families).toBe(false)
    expect(plan.has_browser).toBe(false)
    expect(plan.has_rust_guests).toBe(false)
    expect(plan.has_static_libs).toBe(false)
    expect(plan.has_webgpu_sdk).toBe(false)
    expect(plan.has_blender).toBe(false)
    expect(plan.has_blender_checks).toBe(false)
  })

  test("Codex checks compose with family selection and survive shared inputs in either order", () => {
    const plan = (...changedFiles: string[]) =>
      planCiMatrix({ eventName: CI_EVENTS.pullRequest, changedFiles })
    const codex = "packages/codex/sources.lock.json"
    const dash = "packages/dash/package.json"
    expect(plan(dash).has_codex_checks).toBe(false)
    expect(plan("packages/codex/browser/sign-in.ts").has_codex_checks).toBe(true)
    expect(plan(dash, codex).has_codex_checks).toBe(true)
    expect(plan(dash, codex).families.family).toEqual([FAMILY.DASH])
    expect(plan("bun.lock", codex).has_codex_checks).toBe(true)
    expect(plan(codex, "bun.lock").families.family).toEqual(CANONICAL_FAMILIES)
    expect(plan("packages/codex-other/README.md").selection_reason).toBe(
      SELECTION_REASONS.unknownPath,
    )
  })

  test("a btop profile change selects btop and all browser engines", () => {
    const plan = planCiMatrix({
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/btop/config/btop.conf"],
    })
    expect(plan.selection_reason).toBe(SELECTION_REASONS.scopedFamilies)
    expect(plan.families.family).toEqual([FAMILY.BTOP])
    expect(plan.browser.engine).toEqual(BROWSER_ENGINES)
    expect(plan.has_tools).toBe(true)
    expect(plan.has_rust_guests).toBe(false)
    expect(plan.has_static_libs).toBe(false)
    expect(formatGithubOutputs(plan)).toContain("families_csv=btop\n")
  })

  test("scopes packages/wink PRs to the Wink host tests and the GPU stack job without rebuilding families", () => {
    const plan = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/wink/src/wink_wgsl_cache.c", "packages/wink/README.md"],
    })
    expect(plan.selection_reason).toBe(SELECTION_REASONS.scopedWink)
    expect(plan.families.family).toEqual([])
    expect(plan.rust_guests.guest).toEqual([])
    expect(plan.browser.engine).toEqual([])
    expect(plan.has_tools).toBe(true)
    expect(plan.has_webgpu_sdk).toBe(true)
    expect(plan.has_static_libs).toBe(false)
    expect(plan.has_wink).toBe(true)
  })

  test("scopes packages/webgpu-sdk PRs to tools and webgpu-sdk without rebuilding CLI families", () => {
    const plan = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/webgpu-sdk/src/connection.c"],
    })
    expect(plan.selection_reason).toBe(SELECTION_REASONS.scopedWebGpuSdk)
    expect(plan.has_wink).toBe(true)
    expect(plan.families.family).toEqual([])
    expect(plan.rust_guests.guest).toEqual([])
    expect(plan.browser.engine).toEqual([])
    expect(plan.has_families).toBe(false)
    expect(plan.has_rust_guests).toBe(false)
    expect(plan.has_browser).toBe(false)
    expect(plan.has_tools).toBe(true)
    expect(plan.has_webgpu_sdk).toBe(true)
  })

  test("scopes epoxy-wink PRs to the GPU stack job", () => {
    const plan = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/epoxy-wink/sources.lock.json"],
    })
    expect(plan.selection_reason).toBe(SELECTION_REASONS.scopedWebGpuSdk)
    expect(plan.has_families).toBe(false)
    expect(plan.has_tools).toBe(true)
    expect(plan.has_webgpu_sdk).toBe(true)
  })

  test("checks Blender in the tools job when it or anything it links changes", () => {
    const planFor = (path: string) =>
      planCiMatrix({ ...FULL_OPTIONS, eventName: CI_EVENTS.pullRequest, changedFiles: [path] })
    const blender = planFor("packages/blender/patches/wasi/0001-platform-configuration.patch")
    expect(blender.selection_reason).toBe(SELECTION_REASONS.scopedBlender)
    expect(blender.has_blender).toBe(true)
    expect(blender.has_tools).toBe(true)
    expect(blender.has_webgpu_sdk).toBe(false)
    expect(blender.has_static_libs).toBe(false)
    expect(blender.families.family).toEqual([])

    const linked = [
      "packages/static-libs/libraries/onetbb/recipe.ts",
      "packages/epoxy-wink/sources.lock.json",
      "packages/python/scripts/libpython.ts",
      "packages/wink/sources.lock.json",
    ]
    for (const path of linked) {
      expect(planFor(path).has_blender).toBe(true)
      expect(planFor(path).has_blender_checks).toBe(true)
    }
    expect(planFor("packages/jq/scripts/build-jq.ts").has_blender).toBe(false)
  })

  test("skips Blender on unrelated changes even when other jobs run in full", () => {
    const unrelated = [
      "packages/python/README.md",
      "packages/blender/desktop/blender.spec.ts",
      "tools/family-browser-runner.ts",
      "packages/wink/tests/wink-unit.test.ts",
      "packages/static-libs/libraries/zlib/test.ts",
      "packages/program-support/src/lib.rs",
      "packages/jq/scripts/build-jq.ts",
      "Cargo.lock",
      "scripts/qualify-browser.ts",
      ".github/workflows/program-release.yml",
    ]
    for (const eventName of [CI_EVENTS.push, CI_EVENTS.pullRequest]) {
      for (const path of unrelated) {
        expect(planCiMatrix({ eventName, changedFiles: [path] }).has_blender).toBe(false)
      }
      const changedFiles = unrelated.concat("packages/python/scripts/libpython.ts")
      expect(planCiMatrix({ eventName, changedFiles }).has_blender).toBe(true)
      expect(planCiMatrix({ eventName, changedFiles: null }).has_blender).toBe(true)
    }
  })

  test("a terminfo change rebuilds both clear and less", () => {
    const plan = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/coreutils/provenance/clear.source.json"],
    })
    expect(plan.families.family).toEqual([FAMILY.COREUTILS, FAMILY.LESS])
  })

  test("selects a single family on PR without triggering guests", () => {
    const plan = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/jq/scripts/build-jq.ts"],
    })
    expect(plan.selection_reason).toBe(SELECTION_REASONS.scopedFamilies)
    expect(plan.families.family).toEqual(["jq"])
    expect(plan.rust_guests.guest).toEqual([])
    expect(plan.browser.engine).toEqual([...BROWSER_ENGINES])
    expect(plan.has_families).toBe(true)
    expect(plan.has_rust_guests).toBe(false)
    expect(plan.has_browser).toBe(true)
  })

  test("scopes a static library change to its group and the families that link it", () => {
    const zlib = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/static-libs/libraries/zlib/recipe.ts"],
    })
    expect(zlib.selection_reason).toBe(SELECTION_REASONS.scopedStaticLibs)
    // libpng and libtiff link zlib, and so do FreeType and OpenColorIO, so the image, text and
    // color groups rebuild.
    expect(zlib.static_libs.group).toEqual([
      STATIC_LIBRARY_GROUP.COMPRESSION,
      STATIC_LIBRARY_GROUP.IMAGE,
      STATIC_LIBRARY_GROUP.TEXT,
      STATIC_LIBRARY_GROUP.COLOR,
    ])
    expect(zlib.has_static_libs).toBe(true)
    expect(zlib.families.family).toEqual([
      FAMILY.FILE,
      FAMILY.GIT_WASI,
      FAMILY.LIBARCHIVE,
      FAMILY.PYTHON,
      FAMILY.TAR,
    ])
    expect(zlib.browser.engine).toEqual([...BROWSER_ENGINES])
    expect(zlib.has_webgpu_sdk).toBe(false)
    expect(zlib.has_rust_guests).toBe(false)

    const zstd = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/static-libs/libraries/zstd/test.ts"],
    })
    expect(zstd.selection_reason).toBe(SELECTION_REASONS.scopedStaticLibs)
    // libtiff links zstd, and OpenImageIO links libtiff.
    expect(zstd.static_libs.group).toEqual([
      STATIC_LIBRARY_GROUP.COMPRESSION,
      STATIC_LIBRARY_GROUP.IMAGE,
      STATIC_LIBRARY_GROUP.COLOR,
    ])
    expect(zstd.families.family).toEqual([FAMILY.LIBARCHIVE])
    expect(zstd.has_browser).toBe(true)

    const lzma = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/static-libs/libraries/liblzma/recipe.ts"],
    })
    expect(lzma.static_libs.group).toEqual([STATIC_LIBRARY_GROUP.COMPRESSION])
    expect(lzma.families.family).toEqual([FAMILY.LIBARCHIVE])
    expect(lzma.has_browser).toBe(true)

    const openexr = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/static-libs/libraries/openexr/recipe.ts"],
    })
    expect(openexr.static_libs.group).toEqual([
      STATIC_LIBRARY_GROUP.IMAGE,
      STATIC_LIBRARY_GROUP.COLOR,
    ])
    expect(openexr.families.family).toEqual([])
    expect(openexr.has_openexr_tests).toBe(true)
    expect(openexr.openexr_tests.part).toEqual([1, 2, 3, 4])

    // FreeType links Brotli, so a Brotli change rebuilds the text group but not the image group.
    const brotli = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/static-libs/libraries/brotli/recipe.ts"],
    })
    expect(brotli.static_libs.group).toEqual([
      STATIC_LIBRARY_GROUP.COMPRESSION,
      STATIC_LIBRARY_GROUP.TEXT,
    ])

    const yamlCpp = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/static-libs/libraries/yaml-cpp/patches/static-regex-by-value.patch"],
    })
    // OpenColorIO links yaml-cpp.
    expect(yamlCpp.static_libs.group).toEqual([
      STATIC_LIBRARY_GROUP.TEXT,
      STATIC_LIBRARY_GROUP.COLOR,
    ])
    expect(yamlCpp.families.family).toEqual([])
  })

  test("rebuilds every static library group and consumer when the shared driver changes", () => {
    for (const changed of [
      "packages/static-libs/scripts/static-libs.ts",
      "packages/static-libs/sources.lock.json",
    ]) {
      const plan = planCiMatrix({
        ...FULL_OPTIONS,
        eventName: CI_EVENTS.pullRequest,
        changedFiles: [changed],
      })
      expect(plan.static_libs.group).toEqual(
        Object.keys(STATIC_LIBRARY_GROUPS) as StaticLibraryGroup[],
      )
      expect(plan.families.family).toEqual([
        FAMILY.FILE,
        FAMILY.GIT_WASI,
        FAMILY.LIBARCHIVE,
        FAMILY.PYTHON,
        FAMILY.TAR,
      ])
    }
  })

  test("leaves static libraries out of unrelated family and docs-only changes", () => {
    const family = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/tar/scripts/build-tar.ts"],
    })
    expect(family.selection_reason).toBe(SELECTION_REASONS.scopedFamilies)
    expect(family.static_libs.group).toEqual([])
    expect(family.has_static_libs).toBe(false)

    const docs = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["docs/building.md"],
    })
    expect(docs.has_static_libs).toBe(false)
  })

  test("qualifies Git-only changes on all engines", () => {
    const plan = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/git-wasi/scripts/build-git-wasi.ts"],
    })
    expect(plan.families.family).toEqual(["git-wasi"])
    expect(plan.browser.engine).toEqual([...BROWSER_ENGINES])
  })

  test("preserves canonical family ordering across multi-family PR diffs", () => {
    const plan = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/tar/tests/tar-wasi.test.ts", "packages/awk/scripts/build-awk.ts"],
    })
    expect(plan.families.family).toEqual(["awk", "tar"])
  })

  test("selects the guest crates for coreutils, which links them, and not for findutils", () => {
    const planFor = (...changedFiles: string[]) =>
      planCiMatrix({ ...FULL_OPTIONS, eventName: CI_EVENTS.pullRequest, changedFiles })
    const coreutils = planFor("packages/coreutils/src/echo.rs")
    expect(coreutils.families.family).toEqual(["coreutils"])
    expect(coreutils.rust_guests.guest).toEqual([...GUEST_CRATES])
    expect(coreutils.has_rust_guests).toBe(true)

    const findutils = planFor("packages/findutils/scripts/build-findutils.ts")
    expect(findutils.families.family).toEqual(["findutils"])
    expect(findutils.has_rust_guests).toBe(false)
  })

  test("runs full matrix on shared tools, locks, guest crates, workflows, unknown paths, and incomplete diffs", () => {
    const cases: ReadonlyArray<{
      readonly files: readonly string[] | null
      readonly reason: SelectionReason
    }> = [
      { files: ["waffle-sdk.lock.json"], reason: SELECTION_REASONS.sharedInput },
      { files: ["Cargo.lock"], reason: SELECTION_REASONS.sharedInput },
      { files: ["tools/release-schema.ts"], reason: SELECTION_REASONS.sharedInput },
      { files: ["scripts/ci-plan.ts"], reason: SELECTION_REASONS.sharedInput },
      { files: [".github/workflows/ci.yml"], reason: SELECTION_REASONS.sharedInput },
      { files: ["packages/program-support/src/lib.rs"], reason: SELECTION_REASONS.sharedInput },
      { files: ["unexpected-top-level.txt"], reason: SELECTION_REASONS.unknownPath },
      { files: null, reason: SELECTION_REASONS.incompleteDiff },
      { files: [], reason: SELECTION_REASONS.incompleteDiff },
    ]
    for (const entry of cases) {
      const plan = planCiMatrix({
        ...FULL_OPTIONS,
        eventName: CI_EVENTS.pullRequest,
        changedFiles: entry.files,
      })
      expect(plan.selection_reason).toBe(entry.reason)
      expect(plan.families.family).toEqual([...CANONICAL_FAMILIES])
      expect(plan.rust_guests.guest).toEqual([...GUEST_CRATES])
      expect(plan.browser.engine).toEqual([...BROWSER_ENGINES])
    }
  })

  test("skips family, guest and browser jobs on explicit docs-only PRs", () => {
    const plan = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["README.md", "AGENTS.md", "docs/releasing.md"],
    })
    expect(plan.selection_reason).toBe(SELECTION_REASONS.docsOnly)
    expect(plan.families.family).toEqual([])
    expect(plan.rust_guests.guest).toEqual([])
    expect(plan.browser.engine).toEqual([])
    expect(plan.has_families).toBe(false)
    expect(plan.has_rust_guests).toBe(false)
    expect(plan.has_browser).toBe(false)
    expect(plan.has_tools).toBe(true)
    expect(plan.has_webgpu_sdk).toBe(false)
  })

  test("treats committed hardware receipts as non-build inputs", () => {
    const receiptOnly = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["qualification/hardware/python/pc-nvidia-vulkan.json"],
    })
    expect(receiptOnly.selection_reason).toBe(SELECTION_REASONS.docsOnly)
    expect(receiptOnly.has_families).toBe(false)
    expect(receiptOnly.has_tools).toBe(true)

    const withFamily = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["qualification/hardware/jq/m1-metal.json", "packages/jq/README.md"],
    })
    expect(withFamily.selection_reason).toBe(SELECTION_REASONS.scopedFamilies)
    expect(withFamily.families.family).toEqual(["jq"])
  })

  test("a Codex-only push keeps the full main matrix", () => {
    const push = (path: string) => planCiMatrix({ eventName: CI_EVENTS.push, changedFiles: [path] })
    expect(push("packages/codex/sources.lock.json")).toEqual(
      push("packages/dash/sources.lock.json"),
    )
  })

  test("runs full matrix on push to main and workflow_dispatch", () => {
    for (const eventName of [CI_EVENTS.push, CI_EVENTS.workflowDispatch]) {
      const plan = planCiMatrix({
        ...FULL_OPTIONS,
        eventName,
        changedFiles: ["README.md"],
      })
      expect(plan.selection_reason).toBe(SELECTION_REASONS.fullEvent)
      expect(plan.families.family).toEqual([...CANONICAL_FAMILIES])
    }
  })

  test("parses git diff --name-status -z including renames, copies, and deletions, and rejects malformed records", () => {
    const raw = Buffer.from(
      "M\0packages/awk/scripts/build-awk.ts\0" +
        "D\0packages/grep/tests/old.test.ts\0" +
        "R100\0packages/sed/a.ts\0packages/tar/b.ts\0" +
        "C100\0packages/jq/src.ts\0packages/diffutils/dst.ts\0",
      "utf8",
    )
    const files = parseGitNameStatusZ(raw)
    expect(files).toEqual([
      "packages/awk/scripts/build-awk.ts",
      "packages/grep/tests/old.test.ts",
      "packages/sed/a.ts",
      "packages/tar/b.ts",
      "packages/jq/src.ts",
      "packages/diffutils/dst.ts",
    ])
    const plan = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: files,
    })
    expect(plan.families.family).toEqual(["awk", "diffutils", "grep", "jq", "sed", "tar"])

    expect(() => parseGitNameStatusZ(Buffer.from("M\0README.md", "utf8"))).toThrow(
      /missing trailing NUL/,
    )
    expect(() => parseGitNameStatusZ(Buffer.from("Z\0README.md\0", "utf8"))).toThrow(
      /Unsupported git diff status token/,
    )
    expect(() => parseGitNameStatusZ(Buffer.from("R999\0docs/a\0docs/b\0", "utf8"))).toThrow(
      /Unsupported git diff status token/,
    )
    expect(() => parseGitNameStatusZ(Buffer.from("C101\0docs/a\0docs/b\0", "utf8"))).toThrow(
      /Unsupported git diff status token/,
    )
    expect(() => parseGitNameStatusZ(Buffer.from("R100\0only-one.ts\0", "utf8"))).toThrow(
      /Incomplete rename\/copy entry/,
    )
  })

  test("preserves literal backslashes as unknown root paths rather than docs-only", () => {
    const plan = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["docs\\file.ts"],
    })
    expect(plan.selection_reason).toBe(SELECTION_REASONS.unknownPath)
    expect(plan.families.family).toEqual([...CANONICAL_FAMILIES])
  })

  test("rejects malformed paths and formats valid GitHub output lines", () => {
    expect(() =>
      planCiMatrix({
        ...FULL_OPTIONS,
        eventName: CI_EVENTS.pullRequest,
        changedFiles: ["/absolute/path.ts"],
      }),
    ).toThrow(/Invalid changed file path/)

    const plan = planCiMatrix({
      ...FULL_OPTIONS,
      eventName: CI_EVENTS.push,
      changedFiles: null,
    })
    const formatted = formatGithubOutputs(plan)
    expect(formatted).toContain(
      'families={"family":["awk","bash","binutils","btop","coreutils","dash"',
    )
    expect(formatted).toContain("has_families=true\n")
    expect(formatted).toContain(
      'static_libs={"group":["compression","image","text","compute","color"]}\n',
    )
    expect(formatted).toContain("has_static_libs=true\n")
    expect(formatted).toContain('openexr_tests={"part":[1,2,3,4]}\n')
    expect(formatted).toContain("has_openexr_tests=true\n")
    expect(formatted).toContain("has_blender=true\nblender_is_out=true\n")
  })

  test("matches the CI job dependencies and parallelism used for the slot budget", () => {
    interface Job {
      needs?: string[]
      strategy?: { "max-parallel"?: number }
    }
    const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
    const { jobs } = YAML.parse(workflow) as { jobs: Record<string, Job> }
    const budget = CI_CONCURRENCY_BUDGET
    const layout = Object.entries(jobs).map(([name, job]) => [
      name,
      [job.needs?.toSorted() ?? [], job.strategy ? job.strategy["max-parallel"] : 1],
    ])
    const dependencies = Object.keys(jobs).filter((job) => job !== "gate")
    dependencies.sort()
    expect(Object.fromEntries(layout)).toEqual({
      plan: [[], 1],
      tools: [["plan"], budget.ciToolsJobs],
      "rust-guests": [["plan"], budget.ciGuestMaxParallel],
      "build-family": [["plan"], budget.ciFamilyMaxParallel],
      "webgpu-sdk": [["plan", "tools"], budget.ciWebGpuSdkJobs],
      "static-libs": [["plan", "tools"], budget.ciStaticLibsMaxParallel],
      "openexr-tests": [["plan", "static-libs"], budget.ciOpenExrTestsMaxParallel],
      blender: [
        ["build-family", "plan", "static-libs", "tools", "webgpu-sdk"],
        budget.ciBlenderJobs,
      ],
      browser: [["build-family", "plan"], budget.ciBrowserJobs],
      gate: [dependencies, 1],
    })
  })

  test("keeps full CI and a release within the GitHub Team hosted runner limit", () => {
    const budget = CI_CONCURRENCY_BUDGET
    // The family and tools branches advance independently while Rust guests can still run.
    const familyPeak = Math.max(budget.ciFamilyMaxParallel, budget.ciBrowserJobs)
    const toolsPeak = Math.max(
      budget.ciToolsJobs,
      budget.ciWebGpuSdkJobs + budget.ciStaticLibsMaxParallel,
      // OpenEXR's tests start when the last static library job ends.
      budget.ciWebGpuSdkJobs + budget.ciOpenExrTestsMaxParallel,
    )
    // Blender starts after both build branches and can overlap the browser, guest and OpenEXR jobs.
    const afterBuilds =
      budget.ciBrowserJobs + budget.ciBlenderJobs + budget.ciOpenExrTestsMaxParallel
    expect(Math.max(familyPeak + toolsPeak, afterBuilds) + budget.ciGuestMaxParallel).toBe(
      budget.ciPeakSlots,
    )
    expect(budget.ciPeakSlots + budget.releasePeakSlots).toBeLessThanOrEqual(
      budget.accountHostedSlotLimit,
    )
    expect(
      1 +
        CANONICAL_FAMILIES.length +
        GUEST_CRATES.length +
        budget.ciToolsJobs +
        budget.ciWebGpuSdkJobs +
        budget.ciBlenderJobs +
        Object.keys(STATIC_LIBRARY_GROUPS).length +
        SEPARATE_LIBRARY_TESTS.parts.length +
        BROWSER_ENGINES.length +
        1,
    ).toBe(budget.ciTotalJobsFull)
    expect(1 + CANONICAL_FAMILIES.length + BROWSER_ENGINES.length + 1 + 1).toBe(
      budget.releaseTotalJobsFull,
    )
  })

  test("expands required payload provider families in CI planning and release preflight", () => {
    const plan = planCiMatrix({
      eventName: CI_EVENTS.pullRequest,
      changedFiles: ["packages/awk/scripts/build.ts"],
      requiresByFamily: {
        [FAMILY.AWK]: [{ family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD }],
      },
    })
    expect(plan.selection_reason).toBe(SELECTION_REASONS.scopedFamilies)
    expect(plan.families.family).toEqual([FAMILY.AWK, FAMILY.PYTHON])

    expect(parseReleaseFamiliesSelection("blender", false)).toEqual([FAMILY.BLENDER, FAMILY.PYTHON])
    expect(parseReleaseFamiliesSelection("all", true)).toEqual([...CANONICAL_FAMILIES])
    expect(() => parseReleaseFamiliesSelection("blender", true)).toThrow(
      /Live publication requires all/,
    )
  })
})
