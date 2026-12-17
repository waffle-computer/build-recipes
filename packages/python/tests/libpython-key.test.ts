import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { test } from "bun:test"
import { STATIC_LIBRARY } from "../../../tools/static-libraries.ts"
import {
  defaultLibpythonPlanInputs,
  libpythonKey,
  libpythonSysrootInputs,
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

for (const [input, variant] of Object.entries(planVariants)) {
  test(`changing the ${input} changes the key`, () => {
    assert.notEqual(libpythonKey(measureLibpythonKeyInputs(process.env, variant)), baselineKey)
  })
}

test("a development sysroot is keyed by its tree, not just its identity", () => {
  const root = mkdtempSync(resolve(tmpdir(), "libpython-key-"))
  try {
    developmentSysrootCase(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function developmentSysrootCase(root: string) {
  const sysroot = resolve(root, "sysroot")
  mkdirSync(sysroot)
  const libc = resolve(sysroot, "libc.a")
  writeFileSync(libc, "first")
  const development = { ...process.env, WAFFLE_DEV_SYSROOT: root }
  const pinned = { ...process.env, WAFFLE_DEV_SYSROOT: undefined }
  const target = { identity: config.identity, sysroot }
  const first = libpythonSysrootInputs(target, development)
  writeFileSync(libc, "second")
  const second = libpythonSysrootInputs(target, development)
  assert.equal(libpythonSysrootInputs(target, pinned).development, null)
  assert.notEqual(first.development, null)
  assert.notEqual(first.development, second.development)
  const keys = new Set(
    [libpythonSysrootInputs(target, pinned), first, second].map((sysrootInputs) =>
      libpythonKey({ ...baseline, sysroot: sysrootInputs }),
    ),
  )
  assert.equal(keys.size, 3)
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
