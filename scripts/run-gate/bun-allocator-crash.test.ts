import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  allocatorFunctionAt,
  BUN_ALLOCATOR_CRASH_BUN_VERSION,
  decodeBunReportTrace,
  matchBunAllocatorCrash,
  type GateOutcome,
} from "./bun-allocator-crash.ts";

const FIXTURES = join(import.meta.dirname, "fixtures");
const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const SEGFAULT = 139;
const THREADED_FOREGROUND = "tests/git-threaded-foreground-wasi.test.ts";

interface CrashReportFixture {
  readonly url: string;
  readonly function: string;
}

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

const reports = JSON.parse(fixture("allocator-crash-reports.json")) as CrashReportFixture[];

function outcome(output: string, overrides: Partial<GateOutcome> = {}): GateOutcome {
  return {
    status: SEGFAULT,
    output,
    testFile: THREADED_FOREGROUND,
    runningBunVersion: BUN_ALLOCATOR_CRASH_BUN_VERSION,
    ...overrides,
  };
}

function asBun145(output: string): string {
  return output
    .replace("Bun v1.4.4 (38afee6c8)", "Bun v1.4.5 (5f1d81a9e)")
    .replace("https://bun.report/1.4.4/", "https://bun.report/1.4.5/");
}

describe("bun.report trace decoding", () => {
  test("covers every captured Bun 1.4.4 allocator crash report", () => {
    expect(reports.length).toBe(24);
  });

  test.each(reports)("top frame of $url is in $function", (report) => {
    const trace = report.url.replace(`https://bun.report/${BUN_ALLOCATOR_CRASH_BUN_VERSION}/`, "");
    const decoded = decodeBunReportTrace(trace);
    expect(decoded?.reason).toBe("2");
    expect(allocatorFunctionAt(decoded?.topFrame ?? -1)?.name).toBe(report.function);
  });

  test("the Bun 1.4.4 FFI null read crash is outside the allocator", () => {
    const trace = /bun\.report\/1\.4\.4\/(\S+)/.exec(fixture("non-allocator-ffi.txt"))?.[1] ?? "";
    const decoded = decodeBunReportTrace(trace);
    expect(decoded?.reason).toBe("2");
    expect(decoded?.topFrame).toBeNumber();
    expect(allocatorFunctionAt(decoded?.topFrame ?? -1)).toBeUndefined();
  });
});

const CI_TRACE =
  "lt138afee6izBggogC6krx0Bsl1s6B621z5B++yz5B_g62q1Bm6tq1Bm6tq1Bm6tq1Bm6tq1Bm6tq1Bm6tq1Bm6tq1Bm6tq1Bm6tq1Bm6tq1Bm6tq1Bm6tq1B2t4q1Bm6tq1BA2AA";
const TRACE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/_=";
const FUZZ_CASES = 20_000;
const FUZZ_MAX_LENGTH = 96;
const HANG_CAP_MS = 60_000;

function traceOf(url: string): string {
  return url.replace(`https://bun.report/${BUN_ALLOCATOR_CRASH_BUN_VERSION}/`, "");
}

/** mulberry32: a small seeded generator, so every fuzz run checks the same inputs. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

function randomTrace(random: () => number, prefix: string): string {
  const length = Math.floor(random() * FUZZ_MAX_LENGTH);
  const chars = Array.from({ length }, () =>
    TRACE_ALPHABET.charAt(Math.floor(random() * TRACE_ALPHABET.length)),
  );
  return prefix + chars.join("");
}

function withTrace(trace: string): string {
  return fixture("allocator-malloc-ci.txt").replace(CI_TRACE, trace);
}

describe("malformed bun.report traces fail closed", () => {
  test("a negative named-object length is rejected, not looped on", () => {
    expect(decodeBunReportTrace("lt138afee6AAECH")).toBeUndefined();
  });

  test(
    "malformed traces return in a separate process instead of hanging",
    () => {
      const decoder = join(import.meta.dirname, "bun-allocator-crash.ts");
      const script = `const { decodeBunReportTrace } = await import(${JSON.stringify(decoder)})
for (const trace of ["lt138afee6AAECH", "lt138afee6AAEDH", "lt138afee6izBggogC6krx0Bsl1s6BA2"]) {
  if (decodeBunReportTrace(trace) !== undefined) process.exit(2)
}
console.log("rejected")`;
      const child = Bun.spawnSync([process.execPath, "-e", script], { timeout: HANG_CAP_MS });
      expect(child.stdout.toString().trim()).toBe("rejected");
      expect(child.exitCode).toBe(0);
    },
    HANG_CAP_MS * 2,
  );

  test.each(["0", "2", "3", "9", "x"])("trace encoding %s is rejected", (encoding) => {
    expect(decodeBunReportTrace(`lt${encoding}${CI_TRACE.slice(3)}`)).toBeUndefined();
  });

  test.each(["b", "B", "u", "w"])("platform %s is rejected", (platform) => {
    expect(decodeBunReportTrace(`${platform}${CI_TRACE.slice(1)}`)).toBeUndefined();
  });

  test("a trace cut off after the segfault reason is rejected", () => {
    expect(decodeBunReportTrace("lt138afee6izBggogC6krx0Bsl1s6BA2")).toBeUndefined();
  });

  test.each(reports)("every proper prefix of $url is rejected", (report) => {
    const trace = traceOf(report.url);
    const accepted = Array.from({ length: trace.length }, (_, end) => trace.slice(0, end)).filter(
      (prefix) => decodeBunReportTrace(prefix) !== undefined,
    );
    expect(accepted).toEqual([]);
  });

  test.each(["A", "AA", "x", "_"])("trailing %s after the fault address is rejected", (extra) => {
    expect(decodeBunReportTrace(CI_TRACE + extra)).toBeUndefined();
  });

  test("a non-segfault reason is rejected", () => {
    expect(decodeBunReportTrace(CI_TRACE.replace(/A2AA$/, "Aa"))).toBeUndefined();
  });

  test.each(["", "lt138afee6", "lt138afee6izBggogC"])(
    "random traces with prefix '%s' never match",
    (prefix) => {
      const random = seededRandom(prefix.length + 0x5eed);
      const matches = Array.from({ length: FUZZ_CASES }, () => randomTrace(random, prefix)).filter(
        (trace) => matchBunAllocatorCrash(outcome(withTrace(trace))) !== undefined,
      );
      expect(matches).toEqual([]);
    },
  );
});

describe("matchBunAllocatorCrash", () => {
  test.each([
    ["allocator-malloc-ci.txt", "mi_malloc"],
    ["allocator-malloc-bytecode.txt", "mi_malloc"],
    ["allocator-zalloc-property-table.txt", "mi_zalloc"],
    ["allocator-thread-exit-ci.txt", "mi_theap_collect_ex"],
  ])("matches the captured crash %s", (name, fn) => {
    const output = fixture(name);
    const crash = matchBunAllocatorCrash(outcome(output));
    expect(crash?.function).toBe(fn);
    expect(crash?.testFile).toBe(THREADED_FOREGROUND);
    expect(output).toContain(crash?.reportUrl ?? "missing");
  });

  test("only the last crash banner counts", () => {
    const nonAllocator = fixture("non-allocator-ffi.txt").replace(
      "tests/ffi-wasi.test.ts",
      THREADED_FOREGROUND,
    );
    const output = `${fixture("allocator-malloc-ci.txt")}\n${nonAllocator}`;
    expect(matchBunAllocatorCrash(outcome(output))).toBeUndefined();
  });

  test("a bun.report URL logged before a non-allocator crash is ignored", () => {
    const nonAllocator = fixture("non-allocator-ffi.txt").replace(
      "tests/ffi-wasi.test.ts",
      THREADED_FOREGROUND,
    );
    const output = `log: https://bun.report/1.4.4/${CI_TRACE}\n${nonAllocator}`;
    expect(matchBunAllocatorCrash(outcome(output))).toBeUndefined();
  });

  test("rejects a Bun 1.4.4 segfault outside the allocator", () => {
    const crash = matchBunAllocatorCrash(
      outcome(fixture("non-allocator-ffi.txt"), { testFile: "tests/ffi-wasi.test.ts" }),
    );
    expect(crash).toBeUndefined();
  });

  test("rejects a plain exit 139 without a Bun crash banner", () => {
    const output =
      "/usr/bin/bash: line 1:  7130 Segmentation fault         (core dumped) bun test tests/git-threaded-foreground-wasi.test.ts\n";
    expect(matchBunAllocatorCrash(outcome(output))).toBeUndefined();
  });

  test("rejects the same allocator crash from Bun 1.4.5", () => {
    expect(
      matchBunAllocatorCrash(outcome(asBun145(fixture("allocator-malloc-ci.txt")))),
    ).toBeUndefined();
  });

  test("rejects an ordinary test failure", () => {
    const crash = matchBunAllocatorCrash(
      outcome(fixture("ordinary-failure.txt"), { status: 1, testFile: "ordinary.test.ts" }),
    );
    expect(crash).toBeUndefined();
  });

  test("rejects an allocator banner unless the exit status is 139", () => {
    expect(
      matchBunAllocatorCrash(outcome(fixture("allocator-malloc-ci.txt"), { status: 1 })),
    ).toBeUndefined();
  });

  test("rejects an allocator banner for a different test file", () => {
    const crash = matchBunAllocatorCrash(
      outcome(fixture("allocator-malloc-ci.txt"), { testFile: "tests/git-local-wasi.test.ts" }),
    );
    expect(crash).toBeUndefined();
  });

  test("stops matching when the running Bun is not 1.4.4", () => {
    const crash = matchBunAllocatorCrash(
      outcome(fixture("allocator-malloc-ci.txt"), { runningBunVersion: "1.5.0" }),
    );
    expect(crash).toBeUndefined();
  });
});

describe("Bun pin", () => {
  test.each([".github/workflows/ci.yml", ".github/workflows/program-release.yml"])(
    "%s pins the Bun version the allocator exception exists for",
    (workflow) => {
      const pin = /^\s*BUN_VERSION: "([^"]+)"$/m.exec(
        readFileSync(join(REPO_ROOT, workflow), "utf8"),
      )?.[1];
      // When the pin moves, delete scripts/run-gate/bun-allocator-crash.ts, its fixtures and the retry in run-gate.ts.
      expect(pin).toBe(BUN_ALLOCATOR_CRASH_BUN_VERSION);
    },
  );
});
