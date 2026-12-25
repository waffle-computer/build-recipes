import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { stageProgram } from "@waffle-os/runtime/tooling"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { pythonSource, sha256 } from "../scripts/python-source.ts"
import { PATCH_LIST, sourcePatches } from "../scripts/source-patches.ts"
import {
  archiveName,
  producerAssets,
  stagePythonPayload,
  toReleaseStdlibDescriptor,
} from "../scripts/stdlib.ts"
import { PYTHON_PRODUCER_SCHEMA } from "../../../tools/payloads/python-descriptor.ts"
import { liveNodeWorkers } from "./node-worker-host.ts"
import { runWithNodeRuntimeSession } from "./runtime.ts"

function minimalWasmGuest(): Uint8Array {
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02,
    0x01, 0x00, 0x05, 0x05, 0x01, 0x01, 0x01, 0x80, 0x20, 0x07, 0x13, 0x02, 0x06, 0x6d, 0x65, 0x6d,
    0x6f, 0x72, 0x79, 0x02, 0x00, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, 0x0a, 0x04,
    0x01, 0x02, 0x00, 0x0b,
  ])
}

async function createMinimalStagedPythonPackage(root: string): Promise<void> {
  const initialLib = join(root, "initial-Lib")
  const host = join(root, "host")
  const producerDir = join(root, "producer")
  const distDir = join(root, "dist")
  mkdirSync(join(initialLib, "encodings"), { recursive: true })
  mkdirSync(join(host, "build", "lib.wasi-wasm32-3.15"), { recursive: true })
  mkdirSync(producerDir, { recursive: true })
  mkdirSync(distDir, { recursive: true })
  writeFileSync(join(initialLib, "os.py"), "# os\n")
  writeFileSync(join(initialLib, "encodings", "__init__.py"), "")
  writeFileSync(join(host, "pybuilddir.txt"), "build/lib.wasi-wasm32-3.15\n")
  writeFileSync(
    join(host, "build", "lib.wasi-wasm32-3.15", "_sysconfigdata__wasi_wasm32-wasip1.py"),
    "build_time_vars = {'MACHDEP': 'wasi'}\n",
  )
  writeFileSync(
    join(host, "build", "lib.wasi-wasm32-3.15", "_sysconfig_vars__wasi_wasm32.json"),
    '{"MACHDEP":"wasi"}',
  )
  writeFileSync(
    join(host, "build", "lib.wasi-wasm32-3.15", "build-details.json"),
    '{"source":"fixture"}',
  )
  const rawWasm = minimalWasmGuest()
  writeFileSync(join(producerDir, "python.wasm"), rawWasm)
  const descriptor = stagePythonPayload(initialLib, host, producerDir, { verifyComplete: false })
  writeFileSync(join(producerDir, "python.NOTICES.txt"), "CPython notices\n")
  writeFileSync(join(producerDir, "python-licenses.json"), '{"files":[]}\n')
  const assets = Object.fromEntries(
    producerAssets.map((name) => [name, sha256(readFileSync(join(producerDir, name)))]),
  )
  const receipt = {
    schema: PYTHON_PRODUCER_SCHEMA,
    revision: pythonSource.revision,
    argv0: pythonSource.argv0,
    stdlib: toReleaseStdlibDescriptor(descriptor),
    cpython: pythonSource.revision,
    source: pythonSource,
    appliedPatches: sourcePatches(PATCH_LIST.INTERPRETER),
    startupRouteId: "python-cpython-c",
    profile: "shared",
    assets,
    archiveBytes: descriptor.compressedBytes,
    tarBytes: descriptor.tarBytes,
    payloadFiles: descriptor.payloadFiles,
    payloadBytes: descriptor.payloadBytes,
  }
  const receiptBytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`)
  writeFileSync(join(producerDir, "python-build.json"), receiptBytes)
  writeFileSync(join(distDir, "python-build.json"), receiptBytes)
  writeFileSync(join(distDir, archiveName), readFileSync(join(producerDir, archiveName)))
  await withPinnedProgramPreparation((prepare) => {
    stageProgram(
      join(producerDir, "python.wasm"),
      join(distDir, "python.wasm"),
      {},
      join(producerDir, "python-build.json"),
      { prepare: prepare("python"), emitReferences: false },
    )
  })
}

test("failed installation and payload disposal still close Node workers and the asset server", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-python-runtime-teardown-"))
  try {
    await createMinimalStagedPythonPackage(scratch)
    let capturedOrigin = ""
    await assert.rejects(
      runWithNodeRuntimeSession(
        {
          packageRoot: scratch,
          disposeInstallation: async () => {
            throw new Error("simulated installation disposal failure")
          },
          disposePayload: async () => {
            throw new Error("simulated payload disposal failure")
          },
        },
        async ({ serverOrigin }) => {
          capturedOrigin = serverOrigin
          const ok = await fetch(new URL("/dist/python-build.json", serverOrigin))
          assert.equal(ok.status, 200)
        },
      ),
      /SuppressedError|simulated (?:installation|payload) disposal failure/,
    )
    assert.equal(liveNodeWorkers(), 0, "Node workers must shut down even when disposal fails")
    assert.ok(capturedOrigin.length > 0)
    await assert.rejects(fetch(new URL("/dist/python-build.json", capturedOrigin)))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
