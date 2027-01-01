import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { createDeterministicTarGz } from "@waffle-os/runtime/tooling";
import {
  FAMILY_PAYLOADS,
  STOCK_CONFIGS,
  payloadFilename,
  type ConfigFamily,
} from "../release-schema.ts";
import { describePayloadArchive } from "./archive.ts";

export function configFilename(family: ConfigFamily) {
  return payloadFilename(family, FAMILY_PAYLOADS[family][0]!.name);
}

export function configArchive(family: ConfigFamily, stock: Uint8Array) {
  const config = STOCK_CONFIGS[family];
  assert.equal(
    createHash("sha256").update(stock).digest("hex"),
    config.sha256,
    `Expected stock ${config.source}`,
  );
  return createDeterministicTarGz([{ path: config.member, bytes: stock, mode: 0o644 }]);
}

export function verifyConfigArchive(
  family: ConfigFamily,
  archive: Uint8Array,
  stock: Uint8Array,
  label: string,
) {
  const expected = configArchive(family, stock);
  const { member, tarBytes } = STOCK_CONFIGS[family];
  // Node and Bun compress differently. Compare the canonical tar, including headers and padding.
  const tar = gunzipSync(archive, { maxOutputLength: tarBytes });
  assert.ok(tar.equals(gunzipSync(expected)), `${label} must contain only the stock ${member}`);
  return describePayloadArchive(archive, label);
}
