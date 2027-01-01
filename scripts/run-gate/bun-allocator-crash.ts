// Bun 1.4.4 allocator crash exception.
//
// Bun 1.4.4 intermittently corrupts a mimalloc page free list in Worker-heavy test files and
// then segfaults inside the allocator. No Bun release fixes it: 1.4.5 ships the same mimalloc,
// and Bun main replaced the allocator after 1.4.5. This module recognizes exactly that crash so a
// single-file gate can be retried once (run-gate.ts).
//
// TODO(bun-1.4.4-allocator-crash): delete this module, its fixtures and the retry in
// run-gate.ts once the Bun pin moves to a stable release that passes the repeated
// git-wasi threaded foreground loop. bun-allocator-crash.test.ts fails when the pin moves
// while this exception still exists.

export const BUN_ALLOCATOR_CRASH_BUN_VERSION = "1.4.4";
const BUN_COMMIT_PREFIX = "38afee6";
const SEGFAULT_EXIT_STATUS = 139;
const BUN_TEST_SUBCOMMAND = "test";

const BunReportPlatform = { LINUX_X64_GLIBC: "l" } as const;
const BunReportReason = { SEGFAULT: "2" } as const;
const BunReportFrame = { END: 0, NAMED_OBJECT: 1, UNKNOWN: "_", JAVASCRIPT: "=" } as const;

export const AllocatorSite = {
  ALLOCATION: "allocation",
  THREAD_EXIT_COLLECT: "thread-exit-collect",
  HOLE_SWEEP: "hole-sweep",
} as const;
export type AllocatorSiteValue = (typeof AllocatorSite)[keyof typeof AllocatorSite];

interface AllocatorFunction {
  readonly name: string;
  readonly site: AllocatorSiteValue;
  readonly start: number;
  readonly size: number;
}

// Text-section ranges in the official Bun 1.4.4 linux-x64 build (BuildID 588d7307f333…), read with
// `nm -S --defined-only` from that release's bun-linux-x64-profile binary. bun.report frames are
// image-relative addresses into the same build, so a top frame inside one of these functions
// means the fault happened in mimalloc.
const ALLOCATOR_FUNCTIONS: readonly AllocatorFunction[] = [
  { name: "mi_malloc", site: AllocatorSite.ALLOCATION, start: 0x1a4_5620, size: 73 },
  { name: "mi_zalloc", site: AllocatorSite.ALLOCATION, start: 0x1a5_cb90, size: 197 },
  {
    name: "mi_theap_collect_ex",
    site: AllocatorSite.THREAD_EXIT_COLLECT,
    start: 0x1e4_df90,
    size: 2212,
  },
  { name: "_mi_thread_idle_work", site: AllocatorSite.HOLE_SWEEP, start: 0x1e4_ccb0, size: 4821 },
  {
    name: "mi_page_purge_holes_now",
    site: AllocatorSite.HOLE_SWEEP,
    start: 0x1e4_f460,
    size: 3056,
  },
];

export interface BunAllocatorCrash {
  readonly testFile: string;
  readonly reportUrl: string;
  readonly function: string;
  readonly site: AllocatorSiteValue;
}

export interface GateOutcome {
  readonly status: number;
  readonly output: string;
  readonly testFile: string;
  readonly runningBunVersion: string | undefined;
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const VLQ_CONTINUATION = 0b10_0000;
const VLQ_DIGIT_MASK = 0b1_1111;
const VLQ_DIGIT_BITS = 5;
// A 32-bit signed VLQ needs at most 7 digits; anything longer is not a Bun trace.
const VLQ_MAX_DIGITS = 7;
const COMMIT_LENGTH = 7;
const TRACE_HEADER_LENGTH = 3;
const FEATURE_PARTS = 2;
const FAULT_ADDRESS_PARTS = 2;
// Bun 1.4.4 release builds write trace encoding "1" (oven-sh/bun.report lib/parser.ts). "2" is a
// canary build and "3" adds build flags and registers; neither is the pinned release.
const RELEASE_TRACE_ENCODING = "1";
// `t` is `bun test`, `a` is a script run directly (`bun file.ts`); both appear in real reports.
const BUN_REPORT_COMMANDS: ReadonlySet<string> = new Set(["t", "a"]);

type Cursor = readonly [value: number, next: number];

function decodeVlq(text: string, start: number): Cursor | undefined {
  let value = 0;
  let shift = 0;
  const end = Math.min(text.length, start + VLQ_MAX_DIGITS);
  for (let index = start; index < end; index += 1) {
    const digit = BASE64.indexOf(text.charAt(index));
    if (digit < 0) return undefined;
    value += (digit & VLQ_DIGIT_MASK) * 2 ** shift;
    shift += VLQ_DIGIT_BITS;
    if ((digit & VLQ_CONTINUATION) === 0) {
      const magnitude = Math.floor(value / 2);
      return [value % 2 === 1 ? -magnitude : magnitude, index + 1];
    }
  }
  return undefined;
}

function skipVlqs(text: string, start: number, count: number): number | undefined {
  let index: number | undefined = start;
  for (let part = 0; part < count && index !== undefined; part += 1) {
    index = decodeVlq(text, index)?.[1];
  }
  return index;
}

export interface DecodedTrace {
  /** Image-relative address of the innermost frame, when it is a frame in the bun binary. */
  readonly topFrame: number | undefined;
  readonly reason: string;
}

const UNRESOLVED_FRAME = -1;

/** One stack frame. Bun frames have a positive address; other objects and markers resolve to -1. */
function decodeFrame(trace: string, start: number): Cursor | undefined {
  const marker = trace.charAt(start);
  if (marker === BunReportFrame.UNKNOWN || marker === BunReportFrame.JAVASCRIPT) {
    return [UNRESOLVED_FRAME, start + 1];
  }
  const frame = decodeVlq(trace, start);
  if (!frame || frame[0] < 0) return undefined;
  if (frame[0] !== BunReportFrame.NAMED_OBJECT) return frame;
  const length = decodeVlq(trace, frame[1]);
  if (!length || length[0] <= 0 || length[1] + length[0] > trace.length) return undefined;
  const address = decodeVlq(trace, length[1] + length[0]);
  if (!address || address[0] <= BunReportFrame.NAMED_OBJECT) return undefined;
  return [UNRESOLVED_FRAME, address[1]];
}

function decodeFrames(trace: string, start: number): Cursor | undefined {
  let topFrame: number | undefined;
  let index = start;
  while (index < trace.length) {
    const frame = decodeFrame(trace, index);
    if (!frame || frame[1] <= index) return undefined;
    if (frame[0] === BunReportFrame.END) return [topFrame ?? UNRESOLVED_FRAME, frame[1]];
    topFrame ??= frame[0];
    index = frame[1];
  }
  return undefined;
}

/**
 * Decodes a segfault bun.report trace (the URL path after the version) from a Bun 1.4.4 Linux x64
 * glibc release build, following oven-sh/bun.report `lib/parser.ts` for trace encoding 1. Anything
 * that is not exactly that structure (header, two feature VLQs, frames ending in the terminator,
 * the segfault reason, two fault-address VLQs, then the end of the trace) is not a match.
 */
export function decodeBunReportTrace(trace: string): DecodedTrace | undefined {
  if (trace.charAt(0) !== BunReportPlatform.LINUX_X64_GLIBC) return undefined;
  if (!BUN_REPORT_COMMANDS.has(trace.charAt(1))) return undefined;
  if (trace.charAt(2) !== RELEASE_TRACE_ENCODING) return undefined;
  const afterCommit = TRACE_HEADER_LENGTH + COMMIT_LENGTH;
  if (trace.slice(TRACE_HEADER_LENGTH, afterCommit) !== BUN_COMMIT_PREFIX) return undefined;
  const framesStart = skipVlqs(trace, afterCommit, FEATURE_PARTS);
  const frames = framesStart === undefined ? undefined : decodeFrames(trace, framesStart);
  if (!frames) return undefined;
  const reason = trace.charAt(frames[1]);
  if (reason !== BunReportReason.SEGFAULT) return undefined;
  const end = skipVlqs(trace, frames[1] + 1, FAULT_ADDRESS_PARTS);
  if (end !== trace.length) return undefined;
  return { topFrame: frames[0] === UNRESOLVED_FRAME ? undefined : frames[0], reason };
}

export function allocatorFunctionAt(address: number): AllocatorFunction | undefined {
  return ALLOCATOR_FUNCTIONS.find((fn) => address >= fn.start && address < fn.start + fn.size);
}

function crashedTestFile(output: string): string | undefined {
  const args = /^Args: (.+)$/m.exec(output)?.[1];
  if (!args) return undefined;
  const tokens = Array.from(args.matchAll(/"([^"]*)"/g), (match) => match[1] ?? "");
  if (tokens.length !== 3 || tokens[1] !== BUN_TEST_SUBCOMMAND) return undefined;
  if (!/(^|\/)bun$/.test(tokens[0] ?? "")) return undefined;
  return tokens[2];
}

const ESCAPED_VERSION = BUN_ALLOCATOR_CRASH_BUN_VERSION.replaceAll(".", "\\.");
// Bun opens its crash banner with a rule of 60 `=` characters.
const BANNER_RULE = `\n${"=".repeat(60)}\n`;
const BANNER_VERSION = new RegExp(
  `^Bun v${ESCAPED_VERSION} \\(${BUN_COMMIT_PREFIX}[0-9a-f]*\\) Linux x64$`,
  "m",
);
const BANNER_PANIC = /^panic(?:\([^)]*\))?: Segmentation fault at address 0x[0-9A-F]+$/m;
const REPORT_LINE = new RegExp(
  `^ (https://bun\\.report/${ESCAPED_VERSION}/([A-Za-z0-9_+/=-]+))$`,
  "m",
);

/** The last crash banner in the output, so an earlier banner or URL in a test log cannot stand in for it. */
function lastCrashBanner(output: string): string | undefined {
  const at = `\n${output}`.lastIndexOf(BANNER_RULE);
  return at < 0 ? undefined : `\n${output}`.slice(at);
}

/**
 * Matches the Bun 1.4.4 mimalloc crash: exit status 139, and a last Bun 1.4.4 crash banner for a
 * `bun test <testFile>` process whose own bun.report line decodes to a top frame in mimalloc.
 */
export function matchBunAllocatorCrash(outcome: GateOutcome): BunAllocatorCrash | undefined {
  if (outcome.runningBunVersion !== BUN_ALLOCATOR_CRASH_BUN_VERSION) return undefined;
  if (outcome.status !== SEGFAULT_EXIT_STATUS) return undefined;
  const banner = lastCrashBanner(outcome.output);
  if (!banner || !BANNER_VERSION.test(banner) || !BANNER_PANIC.test(banner)) return undefined;
  if (crashedTestFile(banner) !== outcome.testFile) return undefined;
  const report = REPORT_LINE.exec(banner);
  const decoded = report?.[2] === undefined ? undefined : decodeBunReportTrace(report[2]);
  const fn = decoded?.topFrame === undefined ? undefined : allocatorFunctionAt(decoded.topFrame);
  if (!report?.[1] || !fn) return undefined;
  return { testFile: outcome.testFile, reportUrl: report[1], function: fn.name, site: fn.site };
}
