import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { configArchive, verifyConfigArchive } from "../../../tools/payloads/stock-config.ts"
import { FAMILY, FAMILY_PAYLOADS, STOCK_CONFIGS } from "../../../tools/release-schema.ts"
import { pinnedUpstreamArchivesForFamily } from "../../../tools/offline/upstream-archives.ts"
import { root, upstream } from "../scripts/source.ts"

const family = FAMILY.FASTFETCH

test("the offline recipe fetches just the release archive, including yyjson", () => {
  assert.deepEqual(pinnedUpstreamArchivesForFamily(family, join(root, "..", "..")), [
    upstream.archive,
  ])
  assert.equal(
    upstream.archive.url,
    `https://codeload.github.com/fastfetch-cli/fastfetch/tar.gz/${upstream.commit}`,
  )
})

test("the config archive contains the stock system profile alone", () => {
  const stock = readFileSync(join(root, STOCK_CONFIGS[family].source))
  const archive = configArchive(family, stock)
  const { files, descriptor } = verifyConfigArchive(family, archive, stock, "config")
  const [[member, bytes]] = Array.from(files)
  assert.equal(descriptor.payloadCount, 1)
  assert.equal(descriptor.payloadBytes, STOCK_CONFIGS[family].bytes)
  assert.equal(descriptor.tarBytes, STOCK_CONFIGS[family].tarBytes)
  assert.equal(
    join(FAMILY_PAYLOADS[family][0]!.mountPath, member),
    "/etc/xdg/fastfetch/config.jsonc",
  )
  assert.ok(stock.equals(bytes))
  assert.throws(() => configArchive(family, Buffer.from("{}")), /Expected stock/)
})
