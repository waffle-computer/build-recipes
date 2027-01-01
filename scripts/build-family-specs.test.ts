import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WASI_THREADS_TARGET, readWasiLibcPin, wasiTarget } from "@waffle-os/runtime/tooling"
import { ensureMesonVenv } from "../packages/wink/scripts/build-wink.ts"
import { applyEnvOverrides, restoreEnv } from "../packages/wink/scripts/common.ts"
import { downloadAllAssets } from "./provision-wasi-libc.ts"
import {
  FAMILY_BUILD_GATES,
  FAMILY_RESTORE_GATES,
  FAMILY_VERIFY_GATES,
  ONBOARDED_FAMILIES_LIST,
  QUALIFICATION_MODE,
  readFamilyInventory,
  requiredGatesForFamily,
} from "../tools/family-spec.ts"
import { BLENDER_THREAD_MAXIMUM_PAGES, findLinkedRoute } from "../tools/linked-artifacts.ts"
import { linkedImports } from "../tools/linked-imports/programs.ts"
import {
  defaultReplayRunnerForFamily,
  type OfflineRawRebuildContext,
} from "../tools/offline/family-offline-proof.ts"
import {
  BLENDER_CONTRACT,
  BLENDER_LINKED_ROUTE_ID,
  BLENDER_PROGRAM_ID,
  FAMILY,
} from "../tools/release-schema.ts"
import { parseCliArgs } from "./build-family.ts"
import {
  blenderProducerSpec,
  buildFamilySpecs,
  pkgDir,
  producerSpecForFamily,
  rawRoutesForFamily,
  REPO_ROOT,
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
  expect(family).toBe(FAMILY.BTOP)
  expect(prepareOnly).toBe(true)
  const spec = producerSpecForFamily(FAMILY.BTOP)
  expect(spec.prepareSteps).toEqual([
    {
      name: "btop:prepare",
      cwd: pkgDir(FAMILY.BTOP),
      command: "bun",
      args: ["run", "prepare:source"],
    },
  ])
  expect<readonly string[]>(spec.buildSteps.map((step) => step.name)).toEqual(
    FAMILY_BUILD_GATES[FAMILY.BTOP],
  )
  const restored = (spec.postRestoreBuildSteps ?? []).map((step) => step.name)
  expect<readonly string[]>(["btop:staged-cache:restore"].concat(restored)).toEqual(
    FAMILY_RESTORE_GATES[FAMILY.BTOP],
  )
  expect(spec.rawRoutes).toEqual([
    { routeId: "btop-upstream-cxx", wasmPath: join(pkgDir(FAMILY.BTOP), ".build/btop.wasm") },
  ])
})

test("util-linux rebuilds both programs offline into one folder", async () => {
  const { rebuildRaw, rawRoutes } = buildFamilySpecs()[FAMILY.UTIL_LINUX]
  if (!rebuildRaw) throw new Error("Missing util-linux offline rebuild")
  const calls: (readonly string[])[] = []
  const routes = await rebuildRaw({
    family: FAMILY.UTIL_LINUX,
    hydratedRoot: "/hydrated",
    packageRoot: "/hydrated/packages/util-linux",
    runtimeDir: "/runtime",
    wafflifyArchivePath: "/cli",
    sysroots: new Map([[wasiTarget, "/ordinary"]]),
    upstreamArchives: [],
    outputDir: "/output",
    scratchDir: "/scratch",
    programs: [],
    env: {},
    runOfflineCommand(_command, args) {
      calls.push(args)
      return ""
    },
  })
  const script = "packages/util-linux/scripts/build-util-linux.ts"
  expect(calls).toEqual([[script, "--raw-only", "--out", "/output", "--sysroot", "/ordinary"]])
  const route = { routeId: "util-linux-upstream-c" }
  expect(routes).toEqual([
    { ...route, wasmPath: "/output/column.wasm" },
    { ...route, wasmPath: "/output/rev.wasm" },
  ])
  const built = join(pkgDir(FAMILY.UTIL_LINUX), ".build")
  expect(rawRoutes).toEqual([
    { ...route, wasmPath: join(built, "column.wasm") },
    { ...route, wasmPath: join(built, "rev.wasm") },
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

test("blender CLI producer path, linked memory cap, inventory, and workflow action stay aligned", () => {
  const parsed = parseCliArgs(["blender", "--prepare-only"])
  expect(parsed.family).toBe(FAMILY.BLENDER)
  expect(parsed.prepareOnly).toBe(true)
  expect(parsed.skipBuild).toBe(false)
  expect(() => parseCliArgs(["blender", "--staged-cache-dir", "/tmp/blender-cache"])).toThrow(
    /does not support --staged-cache-dir/,
  )

  const spec = producerSpecForFamily(FAMILY.BLENDER)
  expect(spec).toEqual(blenderProducerSpec())
  expect(spec.family).toBe(FAMILY.BLENDER)
  expect(spec.prepareSteps.map((step) => step.name)).toEqual([
    "blender:test-data",
    "blender:configure",
  ])
  expect<readonly string[]>(spec.buildSteps.map((step) => step.name)).toEqual(
    FAMILY_BUILD_GATES[FAMILY.BLENDER],
  )
  expect<readonly string[]>(spec.verifySteps.map((step) => step.name)).toEqual(
    FAMILY_VERIFY_GATES[FAMILY.BLENDER],
  )
  expect(spec.postRestoreBuildSteps).toBeUndefined()
  expect(() =>
    requiredGatesForFamily(FAMILY.BLENDER, QUALIFICATION_MODE.STAGED_CACHE_RESTORE),
  ).toThrow(/does not support staged-cache-restore/)
  const stageStep = spec.buildSteps.find((step) => step.name === "blender:stage")
  expect(stageStep?.command).toBe(defaultReplayRunnerForFamily(FAMILY.BLENDER))
  const requiredGates = requiredGatesForFamily(FAMILY.BLENDER)
  for (const gate of [
    "blender:test-data",
    "blender:install",
    "blender:stage",
    "blender:test:unit",
  ]) {
    expect(requiredGates).toContain(gate)
  }

  expect(rawRoutesForFamily(FAMILY.BLENDER)).toEqual([
    {
      routeId: BLENDER_LINKED_ROUTE_ID,
      wasmPath: join(pkgDir(FAMILY.BLENDER), ".build/install/usr/bin/blender.wasm"),
    },
  ])
  const route = findLinkedRoute(FAMILY.BLENDER, BLENDER_PROGRAM_ID, WASI_THREADS_TARGET)
  expect(route?.id).toBe(BLENDER_LINKED_ROUTE_ID)
  expect(route?.threadMaximumPages).toBe(BLENDER_THREAD_MAXIMUM_PAGES)
  expect(BLENDER_THREAD_MAXIMUM_PAGES).toBe(61440)
  expect(linkedImports.has(`${BLENDER_LINKED_ROUTE_ID}/${BLENDER_PROGRAM_ID}`)).toBe(true)

  const inventory = readFamilyInventory(REPO_ROOT, FAMILY.BLENDER)
  expect(inventory.files).toEqual([
    "dist/blender.wasm",
    "dist/blender-program.json",
    "dist/blender.wasm.gz",
    "dist/blender.wasm.br",
    "dist/blender-resources.tgz",
    "dist/THIRD_PARTY_NOTICES.txt",
  ])
  expect(inventory.programs).toEqual([
    {
      id: BLENDER_PROGRAM_ID,
      target: WASI_THREADS_TARGET,
      path: BLENDER_CONTRACT.installPath,
      aliases: [],
    },
  ])

  const action = readFileSync(join(REPO_ROOT, ".github/actions/build-family/action.yml"), "utf8")
  expect(action).toContain("inputs.family == 'blender'")
  expect(action).toContain("inputs.family == 'btop' || inputs.family == 'blender'")
})

test("wink meson host environment fails closed offline when absent and succeeds once pre-provisioned", () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-wink-meson-env-"))
  const cacheDir = join(scratch, "wink-sources")
  const archiveDir = join(scratch, "archives")
  mkdirSync(archiveDir, { recursive: true })
  const saved = applyEnvOverrides({
    WAFFLE_WINK_SOURCE_CACHE: cacheDir,
    WAFFLE_UPSTREAM_ARCHIVE_DIR: archiveDir,
  })
  try {
    expect(() => ensureMesonVenv()).toThrow(
      /Strict offline mode .* missing pre-populated meson venv/,
    )

    delete process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
    const provisioned = ensureMesonVenv({
      runProvision: (venvDir, pythonBin) => {
        const binDir = join(venvDir, "bin")
        mkdirSync(binDir, { recursive: true })
        writeFileSync(join(binDir, "meson"), "#!/bin/sh\nexit 0\n")
        writeFileSync(pythonBin, "#!/bin/sh\nexit 0\n")
        chmodSync(join(binDir, "meson"), 0o755)
        chmodSync(pythonBin, 0o755)
      },
    })
    expect(provisioned.mesonBin).toBe(join(cacheDir, "meson-venv", "bin", "meson"))

    process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR = archiveDir
    const offlineCheck = ensureMesonVenv()
    expect(offlineCheck).toEqual(provisioned)
  } finally {
    restoreEnv(saved)
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("provision-wasi-libc --download-all includes source, C sysroots, and C++ sysroots", () => {
  const runtimeRoot = join(REPO_ROOT, "node_modules", "@waffle-os", "runtime")
  const pin = readWasiLibcPin(runtimeRoot)
  const assets = downloadAllAssets(pin)
  const assetNames = assets.map((entry) => entry.asset)
  expect(assets).toHaveLength(5)
  expect(assetNames).toContain(pin.sourceAsset)
  expect(assetNames).toContain(pin.sysroots[wasiTarget].asset)
  expect(assetNames).toContain(pin.sysroots[WASI_THREADS_TARGET].asset)
  expect(assetNames).toContain(pin.cxxSysroots[wasiTarget].asset)
  expect(assetNames).toContain(pin.cxxSysroots[WASI_THREADS_TARGET].asset)
})

test("a family bundle refuses a C library of one's own", () => {
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "build-family.ts"), "dash"],
    {
      encoding: "utf8",
      env: { ...process.env, WAFFLE_DEV_SYSROOT: "/own/sysroots" },
      timeout: 60_000,
    },
  )
  expect(result.status).toBe(1)
  expect(result.stderr).toContain("Unset WAFFLE_DEV_SYSROOT")
}, 70_000)
