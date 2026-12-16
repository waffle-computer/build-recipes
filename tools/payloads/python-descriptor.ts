import assert from "node:assert/strict"
import { lstatSync, readFileSync } from "node:fs"
import { resolve, sep } from "node:path"
import { describePayloadArchive } from "./archive.ts"
import {
  FAMILY,
  PYTHON_CONTRACT,
  PYTHON_STDLIB_PAYLOAD,
  payloadFilename,
  type ReleasePayloadDescriptor,
} from "../release-schema.ts"

/** The Python producer receipt's stdlib descriptor: the payload descriptor plus CPython identity. */
export type PythonStdlibDescriptor = ReleasePayloadDescriptor & {
  readonly revision: string
  readonly argv0: string
}

export const PYTHON_PRODUCER_SCHEMA = "waffle-python-build/1"
export const PYTHON_PRODUCER_FILENAME = "python-build.json"
export const PYTHON_STDLIB_FILENAME = payloadFilename(FAMILY.PYTHON, PYTHON_STDLIB_PAYLOAD)
export const PYTHON_REQUIRED_ASSETS = [
  "python.wasm",
  "python-program.json",
  PYTHON_PRODUCER_FILENAME,
  PYTHON_STDLIB_FILENAME,
] as const
export const PYTHON_RETIRED_PAYLOAD_PATTERN = /(?:^|\/)python-(?:files(?:\/|$)|stdlib\.json$)/
export const PYTHON_CANONICAL_ARGV0 = PYTHON_CONTRACT.argv0
export const PYTHON_UPSTREAM_ARCHIVE = Object.freeze({
  url: "https://www.python.org/ftp/python/3.15.2/Python-3.15.2.tar.xz",
  sha256: "8b5536d280142ecf6cdfe15d12a21ba1c65e300bbf7b28a8d0cdb849575797de",
  bytes: 27960396,
  label: "cpython",
})

export type PythonProducerReceipt = {
  readonly schema: typeof PYTHON_PRODUCER_SCHEMA
  readonly revision: string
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
  assert.ok(
    typeof raw.revision === "string" && HEX_40.test(raw.revision),
    "Python stdlib revision must be a 40-char lowercase git sha",
  )
  assert.equal(raw.argv0, PYTHON_CANONICAL_ARGV0, `Python argv0 must be ${PYTHON_CANONICAL_ARGV0}`)
  const compressedBytes = positiveSafeInt(raw.compressedBytes, "stdlib.compressedBytes")
  assert.ok(
    typeof raw.compressedSha256 === "string" && HEX_64.test(raw.compressedSha256),
    "stdlib.compressedSha256 must be lowercase 64-hex",
  )
  const tarBytes = positiveSafeInt(raw.tarBytes, "stdlib.tarBytes")
  const payloadCount = positiveSafeInt(raw.payloadCount, "stdlib.payloadCount")
  const payloadBytes = positiveSafeInt(raw.payloadBytes, "stdlib.payloadBytes")
  return {
    revision: raw.revision,
    argv0: raw.argv0,
    compressedBytes,
    compressedSha256: raw.compressedSha256,
    tarBytes,
    payloadCount,
    payloadBytes,
  }
}

const STDLIB_DESCRIPTOR_FIELDS = [
  "compressedBytes",
  "compressedSha256",
  "tarBytes",
  "payloadCount",
  "payloadBytes",
] as const

function verifyPythonStdlibTarball(
  stdlibBytes: Buffer,
  descriptor: PythonStdlibDescriptor,
): ReadonlyMap<string, Uint8Array> {
  const described = describePayloadArchive(stdlibBytes, PYTHON_STDLIB_FILENAME)
  for (const field of STDLIB_DESCRIPTOR_FIELDS) {
    assert.equal(
      described.descriptor[field],
      descriptor[field],
      `${PYTHON_STDLIB_FILENAME} ${field} disagrees with ${PYTHON_PRODUCER_FILENAME} descriptor`,
    )
  }
  return described.files
}

export function verifyPythonProducerReceipt(
  directory: string,
  producerBytes: Uint8Array,
): {
  readonly receipt: PythonProducerReceipt
  readonly descriptor: PythonStdlibDescriptor
  readonly stdlibBytes: Buffer
  readonly stdlibFiles: ReadonlyMap<string, Uint8Array>
} {
  const parsed: unknown = JSON.parse(Buffer.from(producerBytes).toString("utf8"))
  assert.ok(isRecord(parsed), "python-build.json must be a JSON object")
  assert.equal(parsed.schema, PYTHON_PRODUCER_SCHEMA, "Unexpected python-build.json schema")
  assert.ok(
    typeof parsed.revision === "string" && HEX_40.test(parsed.revision),
    "python-build.json revision must be a 40-char lowercase git sha",
  )
  assert.equal(parsed.argv0, PYTHON_CANONICAL_ARGV0, "python-build.json argv0 mismatch")
  const descriptor = parsePythonStdlibDescriptor(parsed.stdlib)
  assert.equal(
    descriptor.revision,
    parsed.revision,
    "Python stdlib descriptor revision disagrees with python-build.json",
  )
  const stdlibBytes = assertConfinedRegularFile(directory, PYTHON_STDLIB_FILENAME)
  const stdlibFiles = verifyPythonStdlibTarball(stdlibBytes, descriptor)
  return {
    receipt: {
      schema: PYTHON_PRODUCER_SCHEMA,
      revision: parsed.revision,
      argv0: parsed.argv0,
      stdlib: descriptor,
    },
    descriptor,
    stdlibBytes,
    stdlibFiles,
  }
}
