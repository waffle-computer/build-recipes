import assert from "node:assert/strict"
import {
  spawnSync,
  type SpawnSyncReturns,
  type SpawnSyncOptionsWithBufferEncoding,
} from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { wasiCommandPath } from "@waffle-os/runtime/tooling"
import { currentDateCases, dateCases, fixedTime, type DateCase } from "../fixtures/date-cases.ts"
import source from "../provenance/date.source.json" with { type: "json" }

import { verifyNativeDate } from "./build-native-date-oracle.ts"
import { assertSafeNativeDateArgs } from "./safe-native-date.ts"

const environment = { ...process.env, ...source.oracle.environment }
const script = fileURLToPath(import.meta.url)
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

export function verifyGnuDate() {
  const oracle = verifyNativeDate()
  assert.ok(process.env.GNU_DATE, "Set GNU_DATE to the owned, verified GNU 9.12 cache binary")
  assert.equal(resolve(process.env.GNU_DATE), oracle.path)
  assert.equal(oracle.version, source.oracle.version)
  return oracle
}

function runGnuDate(
  path: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithBufferEncoding,
) {
  assertSafeNativeDateArgs(args)
  return spawnSync(path, args, { ...options, argv0: "date" })
}

/** Runs `date` in the SDK's command runner, with the fixture's fixed clock. */
function runGuest(
  wasm: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithBufferEncoding & { readonly cwd: string },
  timezone = "UTC0",
) {
  const guestEnvironment = Object.entries({ ...source.oracle.environment, TZ: timezone })
  const isMetadata = args.includes("--help") || args.includes("--version")
  return spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      wasiCommandPath(),
      "--argv0",
      "date",
      "--cwd",
      "/",
      "--dir",
      `/=${options.cwd}`,
      "--clock-realtime-ns",
      String(fixedTime.nanoseconds),
    ].concat(
      isMetadata ? [] : ["--require-clock-read"],
      guestEnvironment.flatMap(([name, value]) => ["--env", `${name}=${value}`]),
      "--",
      resolve(wasm),
      args,
    ),
    options,
  )
}

function completed(result: SpawnSyncReturns<Buffer>, name: string) {
  assert.ifError(result.error)
  assert.equal(result.signal, null, name)
  assert.notEqual(result.status, null, name)
  return result
}

function compareOutput(
  fixture: DateCase,
  actual: SpawnSyncReturns<Buffer>,
  expected?: SpawnSyncReturns<Buffer>,
) {
  assert.equal(actual.status, fixture.status, `${fixture.name}: ${actual.stderr}`)
  if (fixture.kind === "unsupported") {
    assert.equal(actual.stdout.length, 0, fixture.name)
    assert.match(actual.stderr.toString(), /setting the clock is not supported/)
    return
  }
  assert.ok(expected)
  assert.equal(actual.status, expected.status, fixture.name)
  if (fixture.kind === "metadata") {
    assert.match(actual.stdout.toString(), /date/)
    assert.equal(actual.stderr.length, 0)
    return
  }
  assert.deepEqual(actual.stdout, expected.stdout, fixture.name)
  assert.equal(actual.stderr.length > 0, expected.stderr.length > 0, fixture.name)
}

export function compareDate(wasm: string, native?: string) {
  const oracle = verifyGnuDate()
  const root = process.env.DATE_SCRATCH_ROOT
  assert.ok(root, "Set DATE_SCRATCH_ROOT to a verified data-drive directory")
  const directory = mkdtempSync(resolve(root, "date-oracle-"))
  try {
    writeFileSync(resolve(directory, "reference"), "real fixture file\n")
    utimesSync(resolve(directory, "reference"), 1709210096, 1709210096)
    writeFileSync(resolve(directory, "dates"), "@0\n2024-02-29 12:34:56 UTC\n")
    const results = dateCases.map((fixture) => {
      const options = {
        cwd: directory,
        env: { ...environment, TZ: fixture.tz ?? "UTC0" },
        input: fixture.input ?? "",
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      }
      // Never invoke a native oracle with a clock-setting option.
      const expected =
        fixture.kind === "unsupported"
          ? undefined
          : completed(runGnuDate(oracle.path, fixture.args, options), fixture.name)
      const actual = completed(
        runGuest(wasm, fixture.args, options, fixture.tz),
        fixture.name,
      )
      compareOutput(fixture, actual, expected)
      if (native && fixture.kind !== "unsupported")
        compareOutput(
          fixture,
          completed(spawnSync(resolve(native), fixture.args, options), fixture.name),
          expected,
        )
      return {
        name: fixture.name,
        status: actual.status,
        stdoutBytes: actual.stdout.length,
        stdoutSha256: sha256(actual.stdout),
        nativeCompared: Boolean(native) && fixture.kind !== "unsupported",
      }
    })
    return {
      oracle,
      guestSha256: sha256(readFileSync(wasm)),
      nativeSha256: native ? sha256(readFileSync(native)) : null,
      clockFixture: {
        nanoseconds: String(fixedTime.nanoseconds),
        scope: "Node WASI oracle only; production runtime clock is unchanged",
      },
      cases: results.concat(compareCurrent(wasm, directory, oracle.path)),
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function compareCurrent(wasm: string, cwd: string, gnu: string) {
  return currentDateCases.map((fixture) => {
    const options = { cwd, env: environment, timeout: 10_000, maxBuffer: 1024 * 1024 }
    const expected = completed(
      runGnuDate(gnu, ["-d", fixedTime.epoch].concat(fixture.args), options),
      fixture.name,
    )
    const actual = completed(
      runGuest(wasm, fixture.args, options),
      fixture.name,
    )
    compareOutput({ ...fixture, status: 0 }, actual, expected)
    return {
      name: fixture.name,
      status: actual.status,
      stdoutBytes: actual.stdout.length,
      stdoutSha256: sha256(actual.stdout),
      nativeCompared: false,
    }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  const [mode, path, native] = process.argv.slice(2)
  assert.ok(
    mode === "--compare" && path,
    "Use --compare /absolute/date.wasm [native-date]",
  )
  console.log(JSON.stringify(compareDate(path, native), null, 2))
}
