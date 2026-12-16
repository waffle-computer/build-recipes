import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  allocatorFunctionAt,
  BUN_ALLOCATOR_CRASH_BUN_VERSION,
  decodeBunReportTrace,
  matchBunAllocatorCrash,
  type GateOutcome,
} from "./bun-allocator-crash.ts"

const FIXTURES = join(import.meta.dirname, "fixtures")
const REPO_ROOT = resolve(import.meta.dirname, "..", "..")
const SEGFAULT = 139
const THREADED_FOREGROUND = "tests/git-threaded-foreground-wasi.test.ts"

interface CrashReportFixture {
  readonly url: string
  readonly function: string
}

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8")
}

const reports = JSON.parse(fixture("allocator-crash-reports.json")) as CrashReportFixture[]

function outcome(output: string, overrides: Partial<GateOutcome> = {}): GateOutcome {
  return {
    status: SEGFAULT,
    output,
    testFile: THREADED_FOREGROUND,
    runningBunVersion: BUN_ALLOCATOR_CRASH_BUN_VERSION,
    ...overrides,
  }
}

function asBun145(output: string): string {
  return output
    .replace("Bun v1.4.4 (38afee6c8)", "Bun v1.4.5 (5f1d81a9e)")
    .replace("https://bun.report/1.4.4/", "https://bun.report/1.4.5/")
}

describe("bun.report trace decoding", () => {
  test("covers every captured Bun 1.4.4 allocator crash report", () => {
    expect(reports.length).toBe(24)
  })

  test.each(reports)("top frame of $url is in $function", (report) => {
    const trace = report.url.replace(`https://bun.report/${BUN_ALLOCATOR_CRASH_BUN_VERSION}/`, "")
    const decoded = decodeBunReportTrace(trace)
    expect(decoded?.reason).toBe("2")
    expect(allocatorFunctionAt(decoded?.topFrame ?? -1)?.name).toBe(report.function)
  })

  test("the Bun 1.4.4 FFI null read crash is outside the allocator", () => {
    const trace = /bun\.report\/1\.4\.4\/(\S+)/.exec(fixture("non-allocator-ffi.txt"))?.[1] ?? ""
    const decoded = decodeBunReportTrace(trace)
    expect(decoded?.reason).toBe("2")
    expect(decoded?.topFrame).toBeNumber()
    expect(allocatorFunctionAt(decoded?.topFrame ?? -1)).toBeUndefined()
  })
})

describe("matchBunAllocatorCrash", () => {
  test.each([
    ["allocator-malloc-ci.txt", "mi_malloc"],
    ["allocator-malloc-bytecode.txt", "mi_malloc"],
    ["allocator-zalloc-property-table.txt", "mi_zalloc"],
    ["allocator-thread-exit-ci.txt", "mi_theap_collect_ex"],
  ])("matches the captured crash %s", (name, fn) => {
    const output = fixture(name)
    const crash = matchBunAllocatorCrash(outcome(output))
    expect(crash?.function).toBe(fn)
    expect(crash?.testFile).toBe(THREADED_FOREGROUND)
    expect(output).toContain(crash?.reportUrl ?? "missing")
  })

  test("rejects a Bun 1.4.4 segfault outside the allocator", () => {
    const crash = matchBunAllocatorCrash(
      outcome(fixture("non-allocator-ffi.txt"), { testFile: "tests/ffi-wasi.test.ts" }),
    )
    expect(crash).toBeUndefined()
  })

  test("rejects a plain exit 139 without a Bun crash banner", () => {
    const output =
      "/usr/bin/bash: line 1:  7130 Segmentation fault         (core dumped) bun test tests/git-threaded-foreground-wasi.test.ts\n"
    expect(matchBunAllocatorCrash(outcome(output))).toBeUndefined()
  })

  test("rejects the same allocator crash from Bun 1.4.5", () => {
    expect(
      matchBunAllocatorCrash(outcome(asBun145(fixture("allocator-malloc-ci.txt")))),
    ).toBeUndefined()
  })

  test("rejects an ordinary test failure", () => {
    const crash = matchBunAllocatorCrash(
      outcome(fixture("ordinary-failure.txt"), { status: 1, testFile: "ordinary.test.ts" }),
    )
    expect(crash).toBeUndefined()
  })

  test("rejects an allocator banner unless the exit status is 139", () => {
    expect(
      matchBunAllocatorCrash(outcome(fixture("allocator-malloc-ci.txt"), { status: 1 })),
    ).toBeUndefined()
  })

  test("rejects an allocator banner for a different test file", () => {
    const crash = matchBunAllocatorCrash(
      outcome(fixture("allocator-malloc-ci.txt"), { testFile: "tests/git-local-wasi.test.ts" }),
    )
    expect(crash).toBeUndefined()
  })

  test("stops matching when the running Bun is not 1.4.4", () => {
    const crash = matchBunAllocatorCrash(
      outcome(fixture("allocator-malloc-ci.txt"), { runningBunVersion: "1.5.0" }),
    )
    expect(crash).toBeUndefined()
  })
})

describe("Bun pin", () => {
  test.each([".github/workflows/ci.yml", ".github/workflows/program-release.yml"])(
    "%s pins the Bun version the allocator exception exists for",
    (workflow) => {
      const pin = /^\s*BUN_VERSION: "([^"]+)"$/m.exec(
        readFileSync(join(REPO_ROOT, workflow), "utf8"),
      )?.[1]
      // When the pin moves, delete scripts/run-gate/bun-allocator-crash.ts, its fixtures and the retry in run-gate.ts.
      expect(pin).toBe(BUN_ALLOCATOR_CRASH_BUN_VERSION)
    },
  )
})
