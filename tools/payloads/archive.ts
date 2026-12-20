import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { readDeterministicTarGzEntries } from "@waffle-os/runtime/tooling"
import type { ReleasePayloadDescriptor } from "../release-schema.ts"

export interface DescribedPayloadArchive {
  readonly descriptor: ReleasePayloadDescriptor
  readonly files: ReadonlyMap<string, Uint8Array>
}

export function assertNoPayloadPathCollisions(
  files: ReadonlyMap<string, Uint8Array>,
  label: string,
): void {
  for (const path of files.keys()) {
    let slash = path.indexOf("/")
    while (slash !== -1) {
      assert.ok(
        !files.has(path.slice(0, slash)),
        `${label}: file path collides with directory prefix (${path})`,
      )
      slash = path.indexOf("/", slash + 1)
    }
  }
}

/** Derive a release payload descriptor from a deterministic, regular-file-only `.tgz` archive. */
export function describePayloadArchive(bytes: Uint8Array, label: string): DescribedPayloadArchive {
  assert.ok(bytes.byteLength > 0, `${label} is empty`)
  const tarBytes = gunzipSync(bytes).byteLength
  const parsed = readDeterministicTarGzEntries(bytes, label, false)
  assert.equal(parsed.symlinks.size, 0, `${label} must not contain symlinks`)
  assert.equal(parsed.directories.size, 0, `${label} must not contain explicit directory entries`)
  assert.ok(parsed.files.size > 0, `${label} must contain at least one file`)
  assertNoPayloadPathCollisions(parsed.files, label)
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
