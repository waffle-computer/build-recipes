import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { wasiTarget } from "@waffle-os/runtime/tooling"
import { buildTint } from "../scripts/build-tint.ts"
import { ensureCppWasiConfig, packageRoot } from "../scripts/common.ts"

const WGSL_MARKER = {
  AST_BEGIN: "=== AST_WGSL_BEGIN ===",
  AST_END: "=== AST_WGSL_END ===",
  IR_BEGIN: "=== IR_WGSL_BEGIN ===",
  IR_END: "=== IR_WGSL_END ===",
} as const

const ATOMIC_OP = {
  IMIN: "imin",
  IMAX: "imax",
} as const

type SignedAtomicOp = (typeof ATOMIC_OP)[keyof typeof ATOMIC_OP]

const INT32_MIN = -2147483648
const INT32_MAX = 2147483647
const ORDERED_POS_FLT_MAX = 0x7f7fffff
const ORDERED_NEG_FLT_MAX = -2139095040 // 0x80800000 as signed i32

const BOUNDARY_VALUES: readonly number[] = [
  INT32_MIN,
  ORDERED_NEG_FLT_MAX,
  -10,
  -1,
  0,
  1,
  5,
  ORDERED_POS_FLT_MAX,
  INT32_MAX,
]

interface WeakCasResult {
  readonly oldValue: number
  readonly exchanged: boolean
}

interface CasCell {
  word: number
  spuriousFailuresLeft: number
  interleavedWrite?: number
  interleavedAfterAttempts?: number
  attempts: number
}

function toI32(value: number): number {
  return value | 0
}

function weakCompareExchange(cell: CasCell, expected: number, desired: number): WeakCasResult {
  cell.attempts += 1
  if (
    cell.interleavedWrite !== undefined &&
    cell.interleavedAfterAttempts !== undefined &&
    cell.attempts === cell.interleavedAfterAttempts
  ) {
    cell.word = toI32(cell.interleavedWrite)
  }
  const observed = toI32(cell.word)
  if (observed !== toI32(expected)) {
    return { oldValue: observed, exchanged: false }
  }
  if (cell.spuriousFailuresLeft > 0) {
    cell.spuriousFailuresLeft -= 1
    return { oldValue: observed, exchanged: false }
  }
  cell.word = toI32(desired)
  return { oldValue: observed, exchanged: true }
}

/** Models pre-0005 Tint lowering: returns atomicCompareExchangeWeak(...).old_value and discards .exchanged. */
function weakBuggyCompareExchange(cell: CasCell, expected: number, desired: number): number {
  return weakCompareExchange(cell, expected, desired).oldValue
}

/** Models 0005 Tint lowering: retries weak CAS until exchanged || old_value != expected. */
function strongCompareExchange(cell: CasCell, expected: number, desired: number): number {
  const cmp = toI32(expected)
  const val = toI32(desired)
  for (;;) {
    const res = weakCompareExchange(cell, cmp, val)
    if (res.exchanged || res.oldValue !== cmp) {
      return res.oldValue
    }
  }
}

function signedMinMaxStep(op: SignedAtomicOp, cur: number, arg: number): number {
  if (op === ATOMIC_OP.IMIN) {
    return cur < arg ? cur : arg
  }
  return cur > arg ? cur : arg
}

function runSignedAtomicCasLoop(
  cell: CasCell,
  op: SignedAtomicOp,
  value: number,
  casFn: (c: CasCell, expected: number, desired: number) => number,
): number {
  let old = toI32(cell.word)
  for (;;) {
    const want = signedMinMaxStep(op, old, toI32(value))
    const prev = casFn(cell, old, want)
    const done = prev === old
    old = prev
    if (done) {
      return old
    }
  }
}

function extractBetween(text: string, start: string, end: string): string {
  const from = text.indexOf(start)
  assert.ok(from >= 0, `Missing marker ${start} in output:\n${text}`)
  const bodyStart = from + start.length
  const to = text.indexOf(end, bodyStart)
  assert.ok(to >= 0, `Missing marker ${end} in output:\n${text}`)
  return text.slice(bodyStart, to).trim()
}

function assertStrongCasWgsl(label: string, wgsl: string): void {
  const weakCalls = wgsl.match(/atomicCompareExchangeWeak\s*\(/g) ?? []
  assert.equal(
    weakCalls.length,
    2,
    `${label}: expected 2 atomicCompareExchangeWeak calls (storage u32 + workgroup i32), got ${weakCalls.length}:\n${wgsl}`,
  )
  const loops = wgsl.match(/\bloop\s*\{/g) ?? []
  assert.ok(
    loops.length >= 2,
    `${label}: expected each OpAtomicCompareExchange lowered inside a retry loop, got ${loops.length}:\n${wgsl}`,
  )
  const exchangedChecks = wgsl.match(/\.exchanged\b/g) ?? []
  assert.ok(
    exchangedChecks.length >= 2,
    `${label}: expected both CAS loops to check .exchanged (not discard it), got ${exchangedChecks.length}:\n${wgsl}`,
  )
  const oldValueReads = wgsl.match(/\.old_value\b/g) ?? []
  assert.ok(
    oldValueReads.length >= 2,
    `${label}: expected both CAS loops to read .old_value, got ${oldValueReads.length}:\n${wgsl}`,
  )
  const mismatchChecks = wgsl.match(/!=/g) ?? []
  assert.ok(
    mismatchChecks.length >= 2,
    `${label}: expected both CAS loops to distinguish genuine mismatch (!= expected) from spurious failure:\n${wgsl}`,
  )
  assert.equal(
    /atomicCompareExchangeWeak\([^)]*\)\.old_value/.test(wgsl),
    false,
    `${label}: must not directly discard .exchanged via atomicCompareExchangeWeak(...).old_value:\n${wgsl}`,
  )
}

function assertBoundaryPairWithSpuriousFailures(
  op: SignedAtomicOp,
  initial: number,
  operand: number,
): void {
  for (const spurious of [0, 1, 3]) {
    const cell: CasCell = { word: initial, spuriousFailuresLeft: spurious, attempts: 0 }
    const ret = runSignedAtomicCasLoop(cell, op, operand, strongCompareExchange)
    assert.equal(ret, initial, `${op}(${initial}, ${operand}) spurious=${spurious} old_value`)
    assert.equal(
      cell.word,
      signedMinMaxStep(op, initial, operand),
      `${op}(${initial}, ${operand}) spurious=${spurious} stored word`,
    )
    assert.equal(cell.attempts, spurious + 1)
  }
}

function assertDeterministicFaultInjection(): void {
  /* 1. Spurious weak failure breaks pre-0005 lowering (drops winning atomicMin(5, -10) store). */
  const buggyCell: CasCell = { word: 5, spuriousFailuresLeft: 1, attempts: 0 }
  const buggyRet = runSignedAtomicCasLoop(buggyCell, ATOMIC_OP.IMIN, -10, weakBuggyCompareExchange)
  assert.equal(buggyRet, 5)
  assert.equal(
    buggyCell.word,
    5,
    "Pre-0005 weak lowering loses the winning store on spurious failure",
  )

  /* 2. With 0005 strong CAS, spurious weak failures retry and commit the winning store. */
  for (const op of [ATOMIC_OP.IMIN, ATOMIC_OP.IMAX]) {
    for (const initial of BOUNDARY_VALUES) {
      for (const operand of BOUNDARY_VALUES) {
        assertBoundaryPairWithSpuriousFailures(op, initial, operand)
      }
    }
  }

  /* 3. Genuine mismatch on direct atomicCompSwap exits immediately without overwriting. */
  const mismatchCell: CasCell = { word: 42, spuriousFailuresLeft: 5, attempts: 0 }
  const mismatchRet = strongCompareExchange(mismatchCell, 5, 9)
  assert.equal(mismatchRet, 42)
  assert.equal(mismatchCell.word, 42)
  assert.equal(mismatchCell.attempts, 1)

  /* 4. Spurious failure followed by concurrent writer mismatch refreshes and applies min/max. */
  const raceCell: CasCell = {
    word: 5,
    spuriousFailuresLeft: 1,
    interleavedWrite: -20,
    interleavedAfterAttempts: 2,
    attempts: 0,
  }
  const raceRet = runSignedAtomicCasLoop(raceCell, ATOMIC_OP.IMIN, -10, strongCompareExchange)
  assert.equal(raceRet, -20)
  assert.equal(raceCell.word, -20)
}

export function runTintStrongCasUnitSuite(): void {
  assertDeterministicFaultInjection()

  const tint = buildTint(wasiTarget)
  const { cfg, env } = ensureCppWasiConfig(wasiTarget)
  const base = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
  const dir = mkdtempSync(join(base, "wink-tint-cas-unit-"))
  try {
    const wasmPath = join(dir, "wink_tint_cas_unit.wasm")
    const runnerPath = join(dir, "run.mjs")
    execFileSync(
      join(cfg.sdk, "bin/clang++"),
      [
        `--target=${wasiTarget}`,
        `--sysroot=${cfg.sysroot}`,
        "-std=c++20",
        "-O1",
        "-fno-exceptions",
        "-fno-rtti",
        `-I${tint.includeDir}`,
        join(packageRoot, "tests/wink_tint_cas_unit.cpp"),
        tint.libWinkTintPath,
        "-Wl,--gc-sections",
        "-Wl,-z,stack-size=4194304",
        "-o",
        wasmPath,
      ],
      { env, stdio: "inherit" },
    )
    writeFileSync(
      runnerPath,
      [
        'import { readFileSync } from "node:fs";',
        'import { WASI } from "node:wasi";',
        'const wasi = new WASI({ version: "preview1", args: ["wink_tint_cas_unit"] });',
        "const mod = await WebAssembly.compile(readFileSync(process.argv[2]));",
        "const inst = await WebAssembly.instantiate(mod, wasi.getImportObject());",
        "wasi.start(inst);",
      ].join("\n"),
    )
    const stdout = execFileSync("node", ["--no-warnings", runnerPath, wasmPath], {
      encoding: "utf8",
    })
    const astWgsl = extractBetween(stdout, WGSL_MARKER.AST_BEGIN, WGSL_MARKER.AST_END)
    const irWgsl = extractBetween(stdout, WGSL_MARKER.IR_BEGIN, WGSL_MARKER.IR_END)
    assertStrongCasWgsl("Tint AST reader", astWgsl)
    assertStrongCasWgsl("Tint IR reader", irWgsl)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
