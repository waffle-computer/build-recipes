import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type { ReleasePayloadDescriptor } from "../release-schema.ts";
import { DeterministicPayloadTar } from "./browser-payload.ts";

export interface DescribedPayloadArchive {
  readonly descriptor: ReleasePayloadDescriptor;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

/**
 * Derive a release payload descriptor from a deterministic, regular-file-only `.tgz` archive
 * using the single canonical streaming tar parser shared with browser consumers.
 */
export function describePayloadArchive(bytes: Uint8Array, label: string): DescribedPayloadArchive {
  assert.ok(bytes.byteLength > 0, `${label} is empty`);
  const tarBytes = gunzipSync(bytes);
  const parser = new DeterministicPayloadTar({ tarBytes: tarBytes.byteLength }, { label });
  parser.push(tarBytes);
  const files = parser.finish();
  assert.ok(files.size > 0, `${label} must contain at least one file`);
  let payloadBytes = 0;
  for (const content of files.values()) payloadBytes += content.byteLength;
  assert.ok(payloadBytes > 0, `${label} must contain file bytes`);
  return {
    descriptor: {
      compressedBytes: bytes.byteLength,
      compressedSha256: createHash("sha256").update(bytes).digest("hex"),
      tarBytes: tarBytes.byteLength,
      payloadCount: files.size,
      payloadBytes,
    },
    files,
  };
}
