import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { createDeterministicTarGz } from "@waffle-os/runtime/tooling"
import { PYTHON_PRODUCER_SCHEMA } from "../../../tools/payloads/python-descriptor.ts"
import { pythonSource, sha256 } from "../scripts/python-source.ts"
import { PATCH_LIST, sourcePatches } from "../scripts/source-patches.ts"
import {
  archiveName,
  assertSelectedLibPaths,
  pythonFileCount,
  pythonStartupRouteId,
  STDLIB_SELECTED_PATHS_SHA256,
  toReleaseStdlibDescriptor,
} from "../scripts/stdlib.ts"
import type { PythonStdlib } from "../src/stdlib-tar.ts"

const generated = "cross-build/wasm32-wasip1/build/lib.wasi-wasm32-3.15"
const standardBuild: Readonly<Record<string, string>> = {
  "cross-build/wasm32-wasip1/pybuilddir.txt": "build/lib.wasi-wasm32-3.15",
  [`${generated}/_missing_stdlib_info.py`]: "missing = ()\n",
  [`${generated}/build-details.json`]: "{}",
  [`${generated}/_sysconfig_vars__wasi_wasm32-wasi.json`]: "{}",
  [`${generated}/_sysconfigdata__wasi_wasm32-wasi.py`]: "build_time_vars = {}\n",
}
const standard: Readonly<Record<string, string>> = {
  "Lib/os.py": "# os\n",
  "Lib/empty.py": "",
  ...standardBuild,
}

const selectedManifest = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../third-party/cpython/selected-stdlib.json"), "utf8"),
) as { readonly sha256: string; readonly files: readonly string[] }
assert.equal(selectedManifest.sha256, STDLIB_SELECTED_PATHS_SHA256)
assertSelectedLibPaths(selectedManifest.files)

const fullBase: Readonly<Record<string, string>> = {
  ...Object.fromEntries(selectedManifest.files.map((rel) => [`Lib/${rel}`, ""])),
  "Lib/os.py": "# os\n",
  ...standardBuild,
}

export function sampleArchive(
  extra: Record<string, string | Uint8Array> = {},
  full = false,
  omit: readonly string[] = [],
) {
  const omitted = new Set(omit)
  const base = full ? { ...fullBase, ...extra } : { ...standard, ...extra }
  const files = Object.entries(base)
    .filter(([path]) => !omitted.has(path))
    .map(([path, body]) => ({
      path,
      bytes: Buffer.from(body),
      mode: 0o644,
    }))
  if (full && Object.keys(extra).length === 0 && omit.length === 0) {
    assert.equal(files.length, pythonFileCount)
  }
  const archive = createDeterministicTarGz(files)
  const descriptor: PythonStdlib = {
    cpython: pythonSource.revision,
    argv0: pythonSource.argv0,
    sha256: sha256(archive),
    compressedBytes: archive.length,
    tarBytes: gunzipSync(archive).length,
    payloadFiles: files.length,
    payloadBytes: files.reduce((sum, item) => sum + item.bytes.length, 0),
  }
  return { files, descriptor, archive }
}

export function producerFixture(
  root: string,
  input: Uint8Array,
  staged = false,
  extra: Record<string, string> = {},
  omit: readonly string[] = [],
) {
  const { descriptor, archive } = sampleArchive(extra, true, omit)
  const assets = {
    "python.wasm": sha256(input),
    [archiveName]: descriptor.sha256,
    "python.NOTICES.txt": sha256("notice"),
    "python-licenses.json": sha256("{}"),
  }
  writeFileSync(resolve(root, archiveName), archive)
  writeFileSync(resolve(root, "python.NOTICES.txt"), "notice")
  writeFileSync(resolve(root, "python-licenses.json"), "{}")
  if (!staged) writeFileSync(resolve(root, "python.wasm"), input)
  return {
    schema: PYTHON_PRODUCER_SCHEMA,
    revision: pythonSource.revision,
    argv0: pythonSource.argv0,
    stdlib: toReleaseStdlibDescriptor(descriptor),
    cpython: pythonSource.revision,
    source: pythonSource,
    appliedPatches: sourcePatches(PATCH_LIST.INTERPRETER),
    startupRouteId: pythonStartupRouteId,
    profile: "shared",
    interpreterBytes: input.length,
    assets,
    archiveBytes: archive.length,
    tarBytes: descriptor.tarBytes,
    payloadFiles: descriptor.payloadFiles,
    payloadBytes: descriptor.payloadBytes,
  }
}
