import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { PreparedReceipt } from "@waffle-os/runtime"
import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { buildWebGpuSdk } from "../../webgpu-sdk/scripts/build-sdk.ts"
import { buildWink } from "../../wink/scripts/build-wink.ts"
import { ensureCppWasiConfig, sha256File, sha256String } from "../../wink/scripts/common.ts"
import { buildEpoxy, buildRoot, packageRoot, repoRoot } from "./build-epoxy.ts"

const TEST_NAME = "epoxy-wink-test"
const TEST_TARGET = WASI_THREADS_TARGET
const TEST_MAIN_STACK_BYTES = 4 * 1024 * 1024
const TEST_MAX_MEMORY_BYTES = 192 * 1024 * 1024
const TEST_CFLAGS = [
  "-std=c11",
  "-O2",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-D_WASI_EMULATED_MMAN",
  "-D_WASI_EMULATED_SIGNAL",
  "-D_WASI_EMULATED_PROCESS_CLOCKS",
  "-D_WASI_EMULATED_GETPID",
] as const
const KEY_FILE_SUFFIX = ".key"
const PREPARED_WASM_FILE = `${TEST_NAME}.prepared.wasm`
const RECEIPT_FILE = `${TEST_NAME}.receipt.json`
const INPUTS_FILE = `${TEST_NAME}.inputs.json`

interface PrebuiltInputs {
  readonly libEpoxySha256: string
  readonly preparedWasmSha256: string
}

export interface BuiltEpoxyTest {
  readonly rawWasmPath: string
  readonly preparedWasmPath: string
  readonly receipt: PreparedReceipt
  readonly libEpoxySha256: string
}

function isCurrent(path: string, key: string): boolean {
  const keyPath = `${path}${KEY_FILE_SUFFIX}`
  return existsSync(path) && existsSync(keyPath) && readFileSync(keyPath, "utf8").trim() === key
}

export async function buildEpoxyTest(): Promise<BuiltEpoxyTest> {
  const epoxy = await buildEpoxy([TEST_TARGET])
  const epoxyTarget = epoxy.targets[TEST_TARGET]
  assert.ok(epoxyTarget, `Missing libepoxy for ${TEST_TARGET}`)
  const sdk = await buildWebGpuSdk([TEST_TARGET])
  const wink = buildWink(TEST_TARGET)
  const { cfg, env } = ensureCppWasiConfig(TEST_TARGET)
  const outDir = join(buildRoot, "tests")
  mkdirSync(outDir, { recursive: true })
  const source = join(packageRoot, "tests/epoxy_wink_test.c")
  const rawWasmPath = join(outDir, `${TEST_NAME}.wasm`)
  const preparedWasmPath = join(outDir, PREPARED_WASM_FILE)
  const receiptPath = join(outDir, RECEIPT_FILE)
  const libs = [
    epoxyTarget.libEpoxyPath,
    wink.libWinkPath,
    wink.libWinkTintPath,
    sdk.targets[TEST_TARGET].webgpuLib,
  ]
  const lockPath = join(repoRoot, "waffle-sdk.lock.json")
  const key = sha256String(
    JSON.stringify({
      inputs: [source, import.meta.filename, lockPath, join(wink.includeDir, "wink.h")]
        .concat(libs)
        .map(sha256File),
      sysroot: cfg.sysroot,
    }),
  )

  if (!isCurrent(rawWasmPath, key) || !existsSync(preparedWasmPath) || !existsSync(receiptPath)) {
    const targetFlags = [`--target=${cfg.target}`, `--sysroot=${cfg.sysroot}`]
    const includeFlags = sdk.includeDirs
      .concat(epoxyTarget.includeDir, wink.includeDir)
      .map((dir) => `-I${dir}`)
    const objPath = join(outDir, `${TEST_NAME}.o`)
    execFileSync(
      cfg.linker,
      cfg.cFlags.concat(targetFlags, TEST_CFLAGS, includeFlags, "-c", source, "-o", objPath),
      {
        env,
        stdio: "inherit",
      },
    )
    const linkArgs = targetFlags.concat(
      "-fno-exceptions",
      objPath,
      libs,
      "-lwasi-emulated-mman",
      "-lwasi-emulated-signal",
      "-lwasi-emulated-process-clocks",
      "-lm",
      cfg.cLinkFlags,
      `-Wl,--import-memory,--export-memory,--shared-memory,--max-memory=${TEST_MAX_MEMORY_BYTES}`,
      `-Wl,-z,stack-size=${TEST_MAIN_STACK_BYTES}`,
      "-Wl,--gc-sections",
      "-Wl,--strip-all",
      "-o",
      rawWasmPath,
    )
    execFileSync(join(cfg.sdk, "bin/clang++"), linkArgs, { env, stdio: "inherit" })
    const prepared = await withPinnedProgramPreparation((prepare) =>
      prepare("epoxy-wink-test").prepare(new Uint8Array(readFileSync(rawWasmPath))),
    )
    writeFileSync(preparedWasmPath, prepared.bytes)
    writeFileSync(receiptPath, JSON.stringify(prepared.operation.receipt, null, 2))
    writeFileSync(`${rawWasmPath}${KEY_FILE_SUFFIX}`, `${key}\n`)
  }
  const inputs: PrebuiltInputs = {
    libEpoxySha256: epoxyTarget.sha256,
    preparedWasmSha256: sha256File(preparedWasmPath),
  }
  writeFileSync(join(outDir, INPUTS_FILE), `${JSON.stringify(inputs, null, 2)}\n`)

  return {
    rawWasmPath,
    preparedWasmPath,
    receipt: JSON.parse(readFileSync(receiptPath, "utf8")) as PreparedReceipt,
    libEpoxySha256: epoxyTarget.sha256,
  }
}

/* The prepared test and receipt from a build on another host (packages/epoxy-wink/.build/tests),
 * so a GPU host only needs a checkout and a browser. */
export function loadPrebuiltEpoxyTest(dir: string): BuiltEpoxyTest {
  const inputs = JSON.parse(readFileSync(join(dir, INPUTS_FILE), "utf8")) as PrebuiltInputs
  const preparedWasmPath = join(dir, PREPARED_WASM_FILE)
  assert.equal(
    sha256File(preparedWasmPath),
    inputs.preparedWasmSha256,
    `Prebuilt ${PREPARED_WASM_FILE} drift`,
  )
  return {
    rawWasmPath: preparedWasmPath,
    preparedWasmPath,
    receipt: JSON.parse(readFileSync(join(dir, RECEIPT_FILE), "utf8")) as PreparedReceipt,
    libEpoxySha256: inputs.libEpoxySha256,
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const built = await buildEpoxyTest()
  console.log(
    JSON.stringify(
      { status: "ok", rawWasmPath: built.rawWasmPath, preparedWasmPath: built.preparedWasmPath },
      null,
      2,
    ),
  )
}
