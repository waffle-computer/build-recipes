import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
import { buildTint } from "../scripts/build-tint.ts"
import { ensureCppWasiConfig, packageRoot, WASI_THREADS_COMPILE_FLAGS } from "../scripts/common.ts"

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

export const EXPECTED_AST_WGSL = `diagnostic(off, derivative_uniformity);

alias RTArr = array<u32>;

struct Buf_atomic {
  /* @offset(0) */
  idx : u32,
  /* @offset(4) */
  out_u : u32,
  /* @offset(8) */
  out_i : i32,
  /* @offset(12) */
  vals : array<atomic<u32>>,
}

struct Buf {
  /* @offset(0) */
  idx : u32,
  /* @offset(4) */
  out_u : u32,
  /* @offset(8) */
  out_i : i32,
  /* @offset(12) */
  vals : RTArr,
}

@binding(0) @group(0) var<storage, read_write> x_13 : Buf_atomic;

var<workgroup> wg_i : atomic<i32>;

fn main_1() {
  var i : u32;
  i = x_13.idx;
  let x_20 = i;
  let cas_ptr = &(x_13.vals[x_20]);
  let cas_expected = 5u;
  let cas_value = 9u;
  var old_value : u32;
  loop {
    let cas_res = atomicCompareExchangeWeak(cas_ptr, cas_expected, cas_value);
    old_value = cas_res.old_value;
    if ((cas_res.exchanged || (old_value != cas_expected))) {
      break;
    }
  }
  let x_26 = old_value;
  x_13.out_u = x_26;
  let cas_ptr_1 = &(wg_i);
  let cas_expected_1 = -10i;
  let cas_value_1 = 42i;
  var old_value_1 : i32;
  loop {
    let cas_res_1 = atomicCompareExchangeWeak(cas_ptr_1, cas_expected_1, cas_value_1);
    old_value_1 = cas_res_1.old_value;
    if ((cas_res_1.exchanged || (old_value_1 != cas_expected_1))) {
      break;
    }
  }
  let x_33 = old_value_1;
  x_13.out_i = x_33;
  return;
}

@compute @workgroup_size(1i, 1i, 1i)
fn main() {
  main_1();
}`

export const EXPECTED_IR_WGSL = `diagnostic(off, derivative_uniformity);

struct Buf_atomic {
  idx : u32,
  out_u : u32,
  out_i : i32,
  vals : array<atomic<u32>>,
}

@group(0u) @binding(0u) var<storage, read_write> v : Buf_atomic;

var<workgroup> wg_i : atomic<i32>;

@compute @workgroup_size(1u, 1u, 1u)
fn main() {
  var i : u32;
  i = v.idx;
  let v_1 = &(v.vals[i]);
  var v_2 : u32;
  loop {
    let v_3 = atomicCompareExchangeWeak(v_1, 5u, 9u);
    let v_4 = v_3.old_value;
    v_2 = v_4;
    if (v_3.exchanged) {
      break;
    }
    if ((v_4 != 5u)) {
      break;
    }
  }
  v.out_u = v_2;
  var v_5 : i32;
  loop {
    let v_6 = atomicCompareExchangeWeak(&(wg_i), -10i, 42i);
    let v_7 = v_6.old_value;
    v_5 = v_7;
    if (v_6.exchanged) {
      break;
    }
    if ((v_7 != -10i)) {
      break;
    }
  }
  v.out_i = v_5;
}`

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

function normalizeWgsl(wgsl: string): string {
  return wgsl
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim()
}

export function assertAstStrongCasWgsl(wgsl: string): void {
  assert.equal(
    normalizeWgsl(wgsl),
    normalizeWgsl(EXPECTED_AST_WGSL),
    "Tint AST reader WGSL must match exact strong-CAS retry fixture",
  )
}

export function assertIrStrongCasWgsl(wgsl: string): void {
  assert.equal(
    normalizeWgsl(wgsl),
    normalizeWgsl(EXPECTED_IR_WGSL),
    "Tint IR reader WGSL must match exact strong-CAS retry fixture",
  )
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

function assertOpBoundaryMatrix(op: SignedAtomicOp): void {
  for (const initial of BOUNDARY_VALUES) {
    for (const operand of BOUNDARY_VALUES) {
      assertBoundaryPairWithSpuriousFailures(op, initial, operand)
    }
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
  assertOpBoundaryMatrix(ATOMIC_OP.IMIN)
  assertOpBoundaryMatrix(ATOMIC_OP.IMAX)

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

  const tint = buildTint(WASI_THREADS_TARGET)
  const { cfg, env } = ensureCppWasiConfig(WASI_THREADS_TARGET)
  const base = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
  const dir = mkdtempSync(join(base, "wink-tint-cas-unit-"))
  try {
    const wasmPath = join(dir, "wink_tint_cas_unit.wasm")
    const runnerPath = join(dir, "run.mjs")
    execFileSync(
      join(cfg.sdk, "bin/clang++"),
      [
        `--target=${WASI_THREADS_TARGET}`,
        `--sysroot=${cfg.sysroot}`,
        "-std=c++20",
        "-O1",
        "-fno-exceptions",
        "-fno-rtti",
      ].concat(
        WASI_THREADS_COMPILE_FLAGS,
        `-I${tint.includeDir}`,
        join(packageRoot, "tests/wink_tint_cas_unit.cpp"),
        tint.libWinkTintPath,
        "-Wl,--gc-sections",
        "-Wl,--max-memory=268435456",
        "-Wl,-z,stack-size=4194304",
        "-o",
        wasmPath,
      ),
      { env, stdio: "inherit" },
    )
    writeFileSync(
      runnerPath,
      [
        'import { readFileSync } from "node:fs";',
        'import { WASI } from "node:wasi";',
        'const wasi = new WASI({ version: "preview1", args: ["wink_tint_cas_unit"] });',
        "const mod = await WebAssembly.compile(readFileSync(process.argv[2]));",
        'const imports = { ...wasi.getImportObject(), wasi: { "thread-spawn": () => -1 } };',
        "const inst = await WebAssembly.instantiate(mod, imports);",
        "wasi.start(inst);",
      ].join("\n"),
    )
    const stdout = execFileSync("node", ["--no-warnings", runnerPath, wasmPath], {
      encoding: "utf8",
    })
    const astWgsl = extractBetween(stdout, WGSL_MARKER.AST_BEGIN, WGSL_MARKER.AST_END)
    const irWgsl = extractBetween(stdout, WGSL_MARKER.IR_BEGIN, WGSL_MARKER.IR_END)
    assertAstStrongCasWgsl(astWgsl)
    assertIrStrongCasWgsl(irWgsl)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
