import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { resolve, sep } from "node:path"

export const PYTHON_PRODUCER_SCHEMA = "waffle-python-build/1"
export const PYTHON_REQUIRED_ASSETS = [
  "python.wasm",
  "python-program.json",
  "python-build.json",
  "python-stdlib.tgz",
] as const
export const PYTHON_RETIRED_PAYLOAD_PATTERN = /(?:^|\/)python-(?:files(?:\/|$)|stdlib\.json$)/
export const PYTHON_CANONICAL_ARGV0 = "/cross-build/wasm32-wasip1/python.wasm"

export type PythonStdlibDescriptor = {
  readonly filename: "python-stdlib.tgz"
  readonly cpythonRevision: string
  readonly argv0: string
  readonly compressedBytes: number
  readonly compressedSha256: string
  readonly tarBytes: number
  readonly fileCount: number
  readonly payloadBytes: number
}

export type PythonProducerReceipt = {
  readonly schema: typeof PYTHON_PRODUCER_SCHEMA
  readonly cpythonRevision: string
  readonly argv0: string
  readonly stdlib: PythonStdlibDescriptor
}

const HEX_64 = /^[0-9a-f]{64}$/
const HEX_40 = /^[0-9a-f]{40}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function positiveSafeInt(value: unknown, label: string): number {
  assert.ok(
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
    `${label} must be a positive safe integer`,
  )
  return value
}

function assertConfinedRegularFile(directory: string, filename: string): Buffer {
  const root = resolve(directory)
  const fullPath = resolve(root, filename)
  assert.ok(fullPath.startsWith(root + sep), `Python asset escapes directory: ${filename}`)
  const stat = lstatSync(fullPath)
  assert.ok(stat.isFile(), `Python asset must be a regular file: ${filename}`)
  const bytes = readFileSync(fullPath)
  assert.ok(bytes.byteLength > 0, `Python asset is empty: ${filename}`)
  return bytes
}

export function parsePythonStdlibDescriptor(raw: unknown): PythonStdlibDescriptor {
  assert.ok(isRecord(raw), "Python stdlib descriptor must be an object")
  assert.equal(
    raw.filename,
    "python-stdlib.tgz",
    "Python stdlib filename must be python-stdlib.tgz",
  )
  assert.ok(
    typeof raw.cpythonRevision === "string" && HEX_40.test(raw.cpythonRevision),
    "Python stdlib cpythonRevision must be a 40-char lowercase git sha",
  )
  assert.equal(raw.argv0, PYTHON_CANONICAL_ARGV0, `Python argv0 must be ${PYTHON_CANONICAL_ARGV0}`)
  const compressedBytes = positiveSafeInt(raw.compressedBytes, "stdlib.compressedBytes")
  assert.ok(
    typeof raw.compressedSha256 === "string" && HEX_64.test(raw.compressedSha256),
    "stdlib.compressedSha256 must be lowercase 64-hex",
  )
  const tarBytes = positiveSafeInt(raw.tarBytes, "stdlib.tarBytes")
  const fileCount = positiveSafeInt(raw.fileCount, "stdlib.fileCount")
  const payloadBytes = positiveSafeInt(raw.payloadBytes, "stdlib.payloadBytes")
  return {
    filename: "python-stdlib.tgz",
    cpythonRevision: raw.cpythonRevision,
    argv0: raw.argv0,
    compressedBytes,
    compressedSha256: raw.compressedSha256,
    tarBytes,
    fileCount,
    payloadBytes,
  }
}

export function verifyPythonProducerReceipt(
  directory: string,
  producerBytes: Uint8Array,
): {
  readonly receipt: PythonProducerReceipt
  readonly descriptor: PythonStdlibDescriptor
  readonly stdlibBytes: Buffer
} {
  const parsed: unknown = JSON.parse(Buffer.from(producerBytes).toString("utf8"))
  assert.ok(isRecord(parsed), "python-build.json must be a JSON object")
  assert.equal(parsed.schema, PYTHON_PRODUCER_SCHEMA, `Unexpected python-build.json schema`)
  assert.ok(
    typeof parsed.cpythonRevision === "string" && HEX_40.test(parsed.cpythonRevision),
    "python-build.json cpythonRevision must be a 40-char lowercase git sha",
  )
  assert.equal(parsed.argv0, PYTHON_CANONICAL_ARGV0, "python-build.json argv0 mismatch")
  const descriptor = parsePythonStdlibDescriptor(parsed.stdlib)
  assert.equal(
    descriptor.cpythonRevision,
    parsed.cpythonRevision,
    "Python stdlib descriptor cpythonRevision disagrees with python-build.json",
  )
  const stdlibBytes = assertConfinedRegularFile(directory, descriptor.filename)
  assert.equal(
    stdlibBytes.byteLength,
    descriptor.compressedBytes,
    "python-stdlib.tgz byte length disagrees with python-build.json descriptor",
  )
  const actualSha = createHash("sha256").update(stdlibBytes).digest("hex")
  assert.equal(
    actualSha,
    descriptor.compressedSha256,
    "python-stdlib.tgz sha256 disagrees with python-build.json descriptor",
  )
  return {
    receipt: {
      schema: PYTHON_PRODUCER_SCHEMA,
      cpythonRevision: parsed.cpythonRevision,
      argv0: parsed.argv0,
      stdlib: descriptor,
    },
    descriptor,
    stdlibBytes,
  }
}
