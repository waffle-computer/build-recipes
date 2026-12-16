import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { readDeterministicTarGzEntries } from "@waffle-os/runtime/tooling"
import type { ReleasePayloadDescriptor } from "../release-schema.ts"

export interface DescribedPayloadArchive {
  readonly descriptor: ReleasePayloadDescriptor
  readonly files: ReadonlyMap<string, Uint8Array>
}

/** Derive a release payload descriptor from a deterministic, symlink-free `.tgz` archive. */
export function describePayloadArchive(bytes: Uint8Array, label: string): DescribedPayloadArchive {
  assert.ok(bytes.byteLength > 0, `${label} is empty`)
  const tarBytes = gunzipSync(bytes).byteLength
  const parsed = readDeterministicTarGzEntries(bytes, label, false)
  assert.equal(parsed.symlinks.size, 0, `${label} must not contain symlinks`)
  assert.ok(parsed.files.size > 0, `${label} must contain at least one file`)
  let payloadBytes = 0
  for (const content of parsed.files.values()) payloadBytes += content.byteLength
  assert.ok(payloadBytes > 0, `${label} must contain file bytes`)
  return {
    descriptor: {
      compressedBytes: bytes.byteLength,
      compressedSha256: createHash("sha256").update(bytes).digest("hex"),
      tarBytes,
      payloadCount: parsed.files.size,
      payloadBytes,
    },
    files: parsed.files,
  }
}
