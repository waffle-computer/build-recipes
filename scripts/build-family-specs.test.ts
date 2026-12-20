import { expect, test } from "bun:test"
import { join } from "node:path"
import { WASI_THREADS_TARGET, wasiTarget } from "@waffle-os/runtime/tooling"
import {
  FAMILY_BUILD_GATES,
  FAMILY_RESTORE_GATES,
  FAMILY_VERIFY_GATES,
  ONBOARDED_FAMILIES_LIST,
} from "../tools/family-spec.ts"
import type { OfflineRawRebuildContext } from "../tools/offline/family-offline-proof.ts"
import { FAMILY } from "../tools/release-schema.ts"
import { parseCliArgs } from "./build-family.ts"
import {
  blenderProducerSpec,
  buildFamilySpecs,
  pkgDir,
  producerSpecForFamily,
} from "./build-family-specs.ts"

test.each(ONBOARDED_FAMILIES_LIST)(
  "%s verify steps are exactly its required verify gates",
  (family) => {
    const steps = buildFamilySpecs()[family].verifySteps.map((step) => step.name)
    expect(steps.toSorted()).toEqual(FAMILY_VERIFY_GATES[family].toSorted())
  },
)

test("btop prepares pinned sources for cold and restored bundles and regenerates notices", () => {
  const { family, prepareOnly } = parseCliArgs(["btop", "--prepare-only"])
  expect(prepareOnly).toBe(true)
  const spec = buildFamilySpecs()[family]
  expect(spec.prepareSteps).toEqual([
    { name: "btop:prepare", cwd: pkgDir(family), command: "bun", args: ["run", "prepare:source"] },
  ])
  expect<readonly string[]>(spec.buildSteps.map((step) => step.name)).toEqual(
    FAMILY_BUILD_GATES[family],
  )
  const restored = spec.postRestoreBuildSteps.map((step) => step.name)
  expect<readonly string[]>(["btop:staged-cache:restore"].concat(restored)).toEqual(
    FAMILY_RESTORE_GATES[family],
  )
  expect(spec.rawRoutes).toEqual([
    { routeId: "btop-upstream-cxx", wasmPath: join(pkgDir(family), ".build/btop.wasm") },
  ])
})

test("btop rebuilds the raw file offline only with the hydrated threaded sysroot", async () => {
  const { rebuildRaw } = buildFamilySpecs()[FAMILY.BTOP]
  if (!rebuildRaw) throw new Error("Missing btop offline rebuild")
  const calls: unknown[] = []
  const context: OfflineRawRebuildContext = {
    family: FAMILY.BTOP,
    hydratedRoot: "/hydrated",
    packageRoot: "/hydrated/packages/btop",
    runtimeDir: "/runtime",
    wafflifyArchivePath: "/cli",
    sysroots: new Map([[wasiTarget, "/ordinary"]]),
    upstreamArchives: [],
    outputDir: "/output",
    scratchDir: "/scratch",
    programs: [],
    env: {},
    runOfflineCommand(...args) {
      calls.push(args)
      return ""
    },
  }
  expect(() => rebuildRaw(context)).toThrow(/missing hydrated wasm32-wasip1-threads/)
  const routes = await rebuildRaw({
    ...context,
    sysroots: new Map([[WASI_THREADS_TARGET, "/cpp"]]),
  })
  expect(calls).toEqual([
    [
      "node",
      [
        "packages/btop/scripts/build-btop.ts",
        "--raw-only",
        "--out",
        "/output/btop.wasm",
        "--sysroot",
        "/cpp",
      ],
      { cwd: "/hydrated", stdio: "inherit" },
    ],
  ])
  expect(routes).toEqual([{ routeId: "btop-upstream-cxx", wasmPath: "/output/btop.wasm" }])
})

test("blender producer spec configures, installs, and verifies packages/blender", () => {
  const spec = blenderProducerSpec()
  expect(producerSpecForFamily(FAMILY.BLENDER)).toEqual(spec)
  expect(spec.family).toBe(FAMILY.BLENDER)
  expect(spec.prepareSteps.map((step) => step.name)).toEqual(["blender:configure"])
  expect(spec.buildSteps.map((step) => step.name)).toEqual(["blender:install"])
  expect(spec.verifySteps.map((step) => step.name)).toEqual([
    "blender:test:unit",
    "blender:test:limits",
    "blender:test:core",
    "blender:test:corpus",
    "blender:typecheck",
  ])
  expect(spec.rawRoutes).toEqual([
    {
      routeId: "blender-upstream-cxx",
      wasmPath: join(pkgDir(FAMILY.BLENDER), ".build/install/usr/bin/blender.wasm"),
    },
  ])
})
