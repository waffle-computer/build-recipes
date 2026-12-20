import { writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { createDeterministicTarGz } from "@waffle-os/runtime/tooling"
import { PYTHON_PRODUCER_SCHEMA } from "../../../tools/payloads/python-descriptor.ts"
import { pythonSource, sha256 } from "../scripts/python-source.ts"
import {
  archiveName,
  pythonFileCount,
  pythonStartupRouteId,
  toReleaseStdlibDescriptor,
} from "../scripts/stdlib.ts"
import type { PythonStdlib } from "../src/stdlib-tar.ts"

const generated = "cross-build/wasm32-wasip1/build/lib.wasi-wasm32-3.15"
const standard = {
  "Lib/os.py": "# os\n",
  "Lib/empty.py": "",
  "cross-build/wasm32-wasip1/pybuilddir.txt": "build/lib.wasi-wasm32-3.15",
  [generated + "/_missing_stdlib_info.py"]: "missing = ()\n",
  [generated + "/build-details.json"]: "{}",
  [generated + "/_sysconfig_vars__wasi_wasm32-wasi.json"]: "{}",
  [generated + "/_sysconfigdata__wasi_wasm32-wasi.py"]: "build_time_vars = {}\n",
}

const fullRequired: Readonly<Record<string, string>> = {
  "Lib/unittest/__init__.py": "# unittest\n",
  "Lib/ensurepip/__init__.py": "# ensurepip\n",
  "Lib/zoneinfo/__init__.py": "# zoneinfo\n",
}

export function sampleArchive(
  extra: Record<string, string | Uint8Array> = {},
  full = false,
  omit: readonly string[] = [],
) {
  const omitted = new Set(omit)
  const base = full ? { ...standard, ...fullRequired, ...extra } : { ...standard, ...extra }
  const files = Object.entries(base)
    .filter(([path]) => !omitted.has(path))
    .map(([path, body]) => ({
      path,
      bytes: Buffer.from(body),
      mode: 0o644,
    }))
  if (full) {
    let index = 0
    while (files.length < pythonFileCount) {
      const path = `Lib/selected_${index++}.py`
      if (omitted.has(path)) continue
      files.push({ path, bytes: Buffer.alloc(0), mode: 0o644 })
    }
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
    appliedPatches: [],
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
