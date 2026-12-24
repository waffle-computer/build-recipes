import assert from "node:assert/strict"
import { test } from "bun:test"
import { STATIC_LIBRARY } from "../../../tools/static-libraries.ts"
import {
  defaultLibpythonPlanInputs,
  libpythonKey,
  libpythonToolchain,
  measureLibpythonKeyInputs,
  type LibpythonPlanInputs,
} from "../scripts/libpython.ts"

const planInputs = defaultLibpythonPlanInputs(libpythonToolchain())
const { config } = planInputs
const baseline = measureLibpythonKeyInputs(process.env, planInputs)
const baselineKey = libpythonKey(baseline)

const PROBE = {
  cFlag: "-DWAFFLE_LIBPYTHON_KEY_PROBE",
  linkFlag: "-Wl,--stack-first",
  memoryStep: 65_536,
  path: "/libpython-key-probe",
} as const

const planVariants: Readonly<Record<string, LibpythonPlanInputs>> = {
  "configuration cFlags": {
    ...planInputs,
    config: { ...config, cFlags: config.cFlags.concat(PROBE.cFlag) },
  },
  "configuration cLinkFlags": {
    ...planInputs,
    config: { ...config, cLinkFlags: config.cLinkFlags.concat(PROBE.linkFlag) },
  },
  "maximum memory": {
    ...planInputs,
    maxMemoryBytes: planInputs.maxMemoryBytes + PROBE.memoryStep,
  },
  "build prefix": {
    ...planInputs,
    buildPrefix: `${planInputs.buildPrefix}-probe`,
  },
  "build directory": {
    ...planInputs,
    buildDirectory: `${planInputs.buildDirectory}-probe`,
  },
  "sysroot path": { ...planInputs, config: { ...config, sysroot: PROBE.path } },
  "sysroot identity": {
    ...planInputs,
    config: { ...config, identity: "0".repeat(64) },
  },
  "SDK path": { ...planInputs, config: { ...config, sdk: PROBE.path } },
  "host runner node": { ...planInputs, node: PROBE.path },
  "SQLite prefix": {
    ...planInputs,
    libraries: { ...planInputs.libraries, [STATIC_LIBRARY.SQLITE]: PROBE.path },
  },
  "host runner command": { ...planInputs, wasiCommand: PROBE.path },
}

test("the key is stable for unchanged inputs", () => {
  assert.equal(libpythonKey(measureLibpythonKeyInputs(process.env, planInputs)), baselineKey)
})

test("a compiler flag from the environment changes the key, and Cargo's folder does not", () => {
  const keyWith = (extra: NodeJS.ProcessEnv) =>
    libpythonKey(measureLibpythonKeyInputs({ ...process.env, ...extra }, planInputs))
  assert.notEqual(keyWith({ CFLAGS: PROBE.cFlag }), baselineKey)
  assert.equal(keyWith({ CARGO_HOME: PROBE.path }), baselineKey)
})

for (const [input, variant] of Object.entries(planVariants)) {
  test(`changing the ${input} changes the key`, () => {
    assert.notEqual(libpythonKey(measureLibpythonKeyInputs(process.env, variant)), baselineKey)
  })
}

test("the key covers the driver, its imports, the pins and the patches", () => {
  const files = new Set(baseline.files.map((file) => file.path))
  const required = [
    "waffle-sdk.lock.json",
    "packages/python/scripts/libpython.ts",
    "packages/python/scripts/python-source.ts",
    "packages/python/src/stdlib-tar.ts",
    "packages/python/third-party/cpython/provenance.json",
    "tools/staged-cache/primitives.ts",
  ].concat(baseline.patches.map((patch) => `packages/python/${patch.path}`))
  for (const path of required) assert.ok(files.has(path), path)
  assert.ok(baseline.plan.hostEnv.CFLAGS?.includes(config.sysroot), "CFLAGS name the sysroot")
})
