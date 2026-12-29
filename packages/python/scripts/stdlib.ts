import assert from "node:assert/strict"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { createDeterministicTarGz, type TarEntry } from "@waffle-os/runtime/tooling"
import {
  PYTHON_PRODUCER_SCHEMA,
  verifyPythonProducerReceipt,
  type PythonStdlibDescriptor,
} from "../../../tools/payloads/python-descriptor.ts"
import {
  BUILD_DIRECTORY,
  BUILD_PREFIX,
  isPrunedArchivePath,
  isPrunedLibPath,
  PRUNED_STDLIB_SUBTREES,
  StdlibTar,
  type PythonInventory,
  type PythonStdlib,
} from "../src/stdlib-tar.ts"
import {
  generatedPythonFiles,
  pythonSource,
  selectStdlibLibFiles,
  sha256,
} from "./python-source.ts"
import { PATCH_LIST, sourcePatches } from "./source-patches.ts"

export { isPrunedArchivePath, isPrunedLibPath, PRUNED_STDLIB_SUBTREES, selectStdlibLibFiles }
export const pythonStartupRouteId = "python-cpython-c"
export const archiveName = "python-stdlib.tgz"
export const producerAssets = [
  archiveName,
  "python.wasm",
  "python.NOTICES.txt",
  "python-licenses.json",
].toSorted()
const LIB_PREFIX = "Lib/"
const markerPath = `${BUILD_PREFIX}/pybuilddir.txt`
const generatedPrefix = `${BUILD_PREFIX}/${BUILD_DIRECTORY}`
const generatedFiles = [
  "_missing_stdlib_info.py",
  "_sysconfig_vars__wasi_wasm32-wasi.json",
  "_sysconfigdata__wasi_wasm32-wasi.py",
  "build-details.json",
].map((name) => `${generatedPrefix}/${name}`)
const buildFiles = [markerPath].concat(generatedFiles)
buildFiles.sort()
// 2,643 upstream Lib files minus 2,012 pruned (Lib/test, Lib/idlelib, Lib/tkinter, Lib/turtledemo)
// = 631 selected Lib files, plus pybuilddir.txt and the four generated files.
export const pythonLibFileCount = 631
export const pythonBuildFileCount = buildFiles.length
export const pythonFileCount = pythonLibFileCount + pythonBuildFileCount
/** SHA-256 of the sorted newline-terminated list of the 631 selected `Lib/`-relative paths. */
export const STDLIB_SELECTED_PATHS_SHA256 =
  "0a1bd49b3b5fce5b81e20f67bf53801447c3cefc9471ae94238f02aa7a76f740"
const fileMode = 0o644

export function selectedLibPathsHash(libRelativePaths: readonly string[]): string {
  return sha256(`${libRelativePaths.toSorted().join("\n")}\n`)
}

export function assertSelectedLibPaths(libRelativePaths: readonly string[]): void {
  assert.equal(
    libRelativePaths.length,
    pythonLibFileCount,
    "Selected CPython stdlib Lib file count",
  )
  assert.equal(
    selectedLibPathsHash(libRelativePaths),
    STDLIB_SELECTED_PATHS_SHA256,
    "Selected CPython stdlib path inventory mismatch",
  )
}

export function toReleaseStdlibDescriptor(descriptor: PythonStdlib): PythonStdlibDescriptor {
  return {
    revision: descriptor.cpython,
    argv0: descriptor.argv0,
    compressedBytes: descriptor.compressedBytes,
    compressedSha256: descriptor.sha256,
    tarBytes: descriptor.tarBytes,
    payloadCount: descriptor.payloadFiles,
    payloadBytes: descriptor.payloadBytes,
  }
}

export function fromReleaseStdlibDescriptor(descriptor: PythonStdlibDescriptor): PythonStdlib {
  return {
    cpython: descriptor.revision,
    argv0: descriptor.argv0,
    sha256: descriptor.compressedSha256,
    compressedBytes: descriptor.compressedBytes,
    tarBytes: descriptor.tarBytes,
    payloadFiles: descriptor.payloadCount,
    payloadBytes: descriptor.payloadBytes,
  }
}

function tree(root: string, prefix: string, names: readonly string[]): TarEntry[] {
  return names.map((name) => ({
    path: `${prefix}/${name}`,
    mode: fileMode,
    bytes: readFileSync(resolve(root, name)),
  }))
}

export interface StagePythonPayloadOptions {
  readonly verifyComplete?: boolean
  /** Replaces the build machine's folders in the generated sysconfig files. */
  readonly logicalPaths?: (text: string) => string
}

/** An absolute path in a sysconfig value, after a quote, a separator or a flag such as `-L`. */
const ABSOLUTE_PATH = /(?<=^|[\s'"=:,;(]|-[A-Z])\/([\w.@+-]+)\/[^\s'":,;)]*/gm
/** Folders that mean the same on every machine and in the guest. */
const COMMON_ROOTS: ReadonlySet<string> = new Set(["bin", "cross-build", "dev", "etc", "usr"])

/** CPython records its configure and compiler command lines, which name the build's folders. */
function assertNoBuildFolders(path: string, bytes: Uint8Array): void {
  const text = Buffer.from(bytes).toString("utf8")
  for (const [found, root = ""] of text.matchAll(ABSOLUTE_PATH)) {
    assert.ok(COMMON_ROOTS.has(root), `${path} contains a path of the build machine: ${found}`)
  }
}

function generatedEntries(root: string, logicalPaths = (text: string) => text): TarEntry[] {
  return tree(root, generatedPrefix, generatedPythonFiles(root)).map((entry) => ({
    ...entry,
    bytes: Buffer.from(logicalPaths(Buffer.from(entry.bytes).toString("utf8"))),
  }))
}

export function stagePythonPayload(
  initialLib: string,
  host: string,
  output: string,
  options: StagePythonPayloadOptions = {},
): PythonStdlib {
  const marker = readFileSync(resolve(host, "pybuilddir.txt"))
  assert.equal(marker.toString().trim(), BUILD_DIRECTORY, "Unexpected pybuilddir.txt")
  const selectedLib = selectStdlibLibFiles(initialLib)
  if (options.verifyComplete !== false) assertSelectedLibPaths(selectedLib)
  const generated = resolve(host, BUILD_DIRECTORY)
  const entries = tree(initialLib, "Lib", selectedLib).concat(
    generatedEntries(generated, options.logicalPaths),
    [{ path: markerPath, mode: fileMode, bytes: marker }],
  )
  const archive = createDeterministicTarGz(entries)
  assert.ok(
    archive.equals(createDeterministicTarGz(entries.toReversed())),
    "Non-deterministic Python archive",
  )
  const result = decode(archive)
  assert.equal(result.files.size, entries.length)
  for (const { path, bytes } of entries) {
    const actual = result.files.get(path)
    assert.ok(actual, path)
    assert.equal(actual.length, bytes.length, path)
    assert.equal(sha256(actual), sha256(bytes), path)
  }
  writeFileSync(resolve(output, archiveName), archive, { flag: "wx" })
  return result.descriptor
}

function decode(archive: Buffer, expected?: PythonInventory, digest = sha256(archive)) {
  const tarBytes =
    expected?.tarBytes ?? archive.readUInt32LE(archive.length - Uint32Array.BYTES_PER_ELEMENT)
  const bytes = gunzipSync(archive, { maxOutputLength: tarBytes })
  const reader = new StdlibTar(expected ?? { tarBytes })
  reader.push(bytes)
  const files = reader.finish()
  for (const [path, content] of files) {
    if (path.startsWith(`${generatedPrefix}/`)) assertNoBuildFolders(path, content)
  }
  const descriptor: PythonStdlib = {
    cpython: pythonSource.revision,
    argv0: pythonSource.argv0,
    sha256: digest,
    compressedBytes: archive.length,
    tarBytes,
    payloadFiles: files.size,
    payloadBytes: Array.from(files.values()).reduce((sum, file) => sum + file.length, 0),
  }
  return { files, descriptor }
}

export function validatePythonPayload(directory: string) {
  return decode(readFileSync(resolve(directory, archiveName)))
}

export function materializePythonPayload(directory: string, root: string): void {
  for (const [path, bytes] of validatePythonPayload(directory).files) {
    const destination = resolve(root, path)
    mkdirSync(dirname(destination), { recursive: true })
    writeFileSync(destination, bytes, { flag: "wx" })
  }
}

function count(value: unknown, name: string): number {
  assert.ok(typeof value === "number" && Number.isSafeInteger(value) && value >= 0, name)
  return value
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value))
  return Object.fromEntries(Object.entries(value))
}

function assertSelectedStdlibArchive(files: ReadonlyMap<string, Uint8Array>): void {
  const paths = Array.from(files.keys())
  const actualBuildFiles = paths.filter((name) => name.startsWith(`${BUILD_PREFIX}/`)).toSorted()
  assert.deepEqual(actualBuildFiles, buildFiles, "Unexpected generated Python files")
  const libPaths = paths
    .filter((name) => name.startsWith(LIB_PREFIX))
    .map((name) => name.slice(LIB_PREFIX.length))
  assert.equal(
    libPaths.length + actualBuildFiles.length,
    files.size,
    "Unexpected non-Lib archive path",
  )
  assertSelectedLibPaths(libPaths)
}

export function assertPythonProducerReceipt(directory: string, original: Buffer, staged = false) {
  const verified = verifyPythonProducerReceipt(directory, original)
  const receipt = record(JSON.parse(original.toString()))
  assert.equal(receipt.schema, PYTHON_PRODUCER_SCHEMA, "Python producer schema mismatch")
  assert.equal(receipt.cpython, pythonSource.revision)
  assert.equal(receipt.revision, pythonSource.revision)
  assert.equal(receipt.argv0, pythonSource.argv0)
  assert.deepEqual(receipt.source, pythonSource, "Pinned CPython source identity")
  assert.equal(receipt.startupRouteId, pythonStartupRouteId, "Python startup route identity")
  assert.equal(receipt.profile, "shared", "Python libc profile provenance")
  assert.deepEqual(
    receipt.appliedPatches,
    sourcePatches(PATCH_LIST.INTERPRETER),
    "Pinned CPython source patches",
  )
  assert.equal(receipt.sourcePatch, undefined, "Legacy CPython PWD startup patch must be absent")
  assert.equal(receipt.payloadFiles, pythonFileCount, "Selected CPython stdlib payload file count")
  const assets = record(receipt.assets)
  const assetNames = Object.keys(assets)
  assetNames.sort()
  assert.deepEqual(assetNames, producerAssets, "Python producer asset set")
  const interpreterBytes = count(receipt.interpreterBytes, "interpreterBytes")
  const archiveBytes = count(receipt.archiveBytes, "archiveBytes")
  const inventory = {
    tarBytes: count(receipt.tarBytes, "tarBytes"),
    payloadBytes: count(receipt.payloadBytes, "payloadBytes"),
    payloadFiles: pythonFileCount,
  }
  assert.equal(verified.descriptor.payloadCount, pythonFileCount)
  assert.equal(verified.descriptor.payloadBytes, inventory.payloadBytes)
  assert.equal(verified.descriptor.tarBytes, inventory.tarBytes)
  assert.equal(verified.descriptor.compressedBytes, archiveBytes)
  if (!staged) {
    assert.deepEqual(
      readdirSync(directory).toSorted(),
      producerAssets.concat("python-build.json").toSorted(),
      "Unexpected Python producer files",
    )
  }
  for (const name of producerAssets) {
    if (name === archiveName || staged) continue
    const bytes = readFileSync(resolve(directory, name))
    assert.equal(sha256(bytes), assets[name], name)
    if (name === "python.wasm") assert.equal(bytes.length, interpreterBytes, "interpreterBytes")
  }
  const archive = readFileSync(resolve(directory, archiveName))
  assert.equal(archive.length, archiveBytes, "archiveBytes")
  const digest = sha256(archive)
  assert.equal(digest, assets[archiveName], archiveName)
  const { descriptor, files } = decode(archive, inventory, digest)
  assertSelectedStdlibArchive(files)
  return { receipt, descriptor, releaseDescriptor: verified.descriptor }
}
