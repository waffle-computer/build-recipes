import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { createDeterministicTarGz } from "@waffle-os/runtime/tooling"
import {
  BTOP_HOME_DEFAULTS_PAYLOAD,
  BTOP_TAR_BYTES,
  FAMILY,
  payloadFilename,
} from "../release-schema.ts"
import { describePayloadArchive, type DescribedPayloadArchive } from "./archive.ts"

export const BTOP_CONFIG_PATH = "config/btop.conf"
export const BTOP_CONFIG_MEMBER = ".config/btop/btop.conf"
export const BTOP_CONFIG_SHA256 = "f7d0cb94999eeda3b9dda0775b1740d1462ec3d472948dfcb9ccaf1fa65a06eb"
export const BTOP_HOME_DEFAULTS_FILENAME = payloadFilename(FAMILY.BTOP, BTOP_HOME_DEFAULTS_PAYLOAD)

export function verifyBtopHomeDefaults(
  archive: Uint8Array,
  stock: Uint8Array,
  label: string,
): DescribedPayloadArchive {
  assert.equal(
    createHash("sha256").update(stock).digest("hex"),
    BTOP_CONFIG_SHA256,
    `Expected stock ${BTOP_CONFIG_PATH}`,
  )
  // Node and Bun compress differently. Compare the canonical tar, including all headers and padding.
  const expected = createDeterministicTarGz([
    { path: BTOP_CONFIG_MEMBER, bytes: stock, mode: 0o644 },
  ])
  const tar = gunzipSync(archive, { maxOutputLength: BTOP_TAR_BYTES })
  assert.ok(
    tar.equals(gunzipSync(expected)),
    `${label} must contain only the stock ${BTOP_CONFIG_MEMBER}`,
  )
  return describePayloadArchive(archive, label)
}
