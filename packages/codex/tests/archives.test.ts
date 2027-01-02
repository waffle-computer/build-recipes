import { test } from "bun:test"
import { checkInventory, inventory } from "../scripts/proof/inventory.ts"
import { checkLockedPackages, lockedPackages } from "../scripts/proof/locked.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ensureCachedArchive } from "../../../tools/offline/archive-download.ts"
import { pinnedSourceIdentity } from "../../../tools/pinned-source.ts"
import { evaluateSpdxExpression, LICENSE_POLICY } from "../../../tools/program-spdx.ts"
import { readPinnedUpstreamArchive } from "../../../tools/runtime-bootstrap.ts"
import {
  crates,
  mxc,
  openssl,
  prepareSources,
  root,
  SOURCES,
  sources,
  upstream,
} from "../scripts/source.ts"

const ARCHIVES = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
const DOWNLOAD_TIMEOUT_MS = 600_000

// Check the archives even on a repeat run with extracted trees. A supplied directory is read-only.
async function checkArchives(): Promise<string> {
  const directory = ARCHIVES ?? join(root, ".build/archives")
  for (const { archive } of Object.values(sources).flat()) {
    if (ARCHIVES === undefined) await ensureCachedArchive(archive, directory)
    else readPinnedUpstreamArchive(directory, archive)
  }
  return directory
}

function crateLicenses(): void {
  for (const [index, source] of sources.crates.entries()) {
    const directory = join(SOURCES, pinnedSourceIdentity(source))
    const { package: pkg } = Bun.TOML.parse(
      readFileSync(join(directory, "Cargo.toml"), "utf8"),
    ) as {
      package: { name: string; version: string; license: string }
    }
    const pin = crates[index]
    assert.equal(pkg.name, pin.name)
    assert.equal(pkg.version, pin.version)
    evaluateSpdxExpression(pkg.license, LICENSE_POLICY.PERMISSIVE, source.archive.label)
  }
}

test(
  "the pinned archives replay offline and the license inventory covers both programs",
  async () => {
    process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR = await checkArchives()
    try {
      const { openssl: library, workspace } = await prepareSources()
      for (const item of checkInventory(workspace))
        console.warn("Release policy does not admit " + item)
      const mxcRoot = join(SOURCES, pinnedSourceIdentity(sources.mxc))
      assert.equal(mxc.spdx, "MIT")
      assert.equal(openssl.spdx, "Apache-2.0")
      assert.equal(upstream.spdx, "Apache-2.0")
      assert.match(readFileSync(join(mxcRoot, "LICENSE.md"), "utf8"), /MIT License/)
      assert.match(
        readFileSync(join(library.tree, "LICENSE.txt"), "utf8"),
        /Apache License\s+Version 2\.0/,
      )
      for (const pin of [upstream, mxc, openssl])
        evaluateSpdxExpression(pin.spdx, LICENSE_POLICY.PERMISSIVE, pin.name)
      crateLicenses()
    } finally {
      if (ARCHIVES === undefined) delete process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
    }
  },
  DOWNLOAD_TIMEOUT_MS,
)

test("dropping a crate from the inventory and both program lists leaves it in Cargo.lock", async () => {
  const { workspace } = await prepareSources()
  const locked = lockedPackages(workspace)
  const entries = new Set(Object.keys(inventory.crates).concat(Object.keys(inventory.buildOnly)))
  assert.ok(entries.delete("adler2@2.0.1"))
  assert.throws(
    () => checkLockedPackages(locked, inventory.outsideGraphs, entries),
    /Missing locked package: adler2@2\.0\.1/,
  )
})
