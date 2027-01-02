import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { programOptimizer } from "@waffle-os/runtime/tooling"
import { pinnedSourceIdentity } from "../../../tools/pinned-source.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { crates, mxc, prepareSources, root, SOURCES, sources, upstream } from "../scripts/source.ts"

test("the lock names every patch, and gives a reason for each", () => {
  const all = crates.map(({ patch }) => patch).concat(upstream.patches, mxc.patch)
  const listed = all.map(({ file }) => file)
  const present = readdirSync(join(root, "patches"), { recursive: true })
    .map((name) => `patches/${name}`)
    .filter((name) => name.endsWith(".patch"))
  assert.deepEqual(listed.toSorted(), present.toSorted())
  const adaptations: readonly { why: string }[] = crates
  for (const { why } of adaptations.concat(mxc, upstream.patches)) assert.match(why, /\w.+\.$/)
})

test("the pinned sources have the licenses that the lock names, and every patch applies", async () => {
  const { workspace, config } = await prepareSources()
  assert.match(readFileSync(join(workspace, "../LICENSE"), "utf8"), /Apache License\s+Version 2\.0/)
  assert.match(readFileSync(join(workspace, "Cargo.toml"), "utf8"), /license = "Apache-2\.0"/)
  const table = readFileSync(config, "utf8")
  for (const { name, version } of crates) assert.ok(table.includes(`"${name}-${version}"`))
})

test("the patched QuickJS bindings include the engine license", async () => {
  await prepareSources()
  const index = crates.findIndex(({ name }) => name === "rquickjs-sys")
  assert.ok(index >= 0)
  const path = join(SOURCES, pinnedSourceIdentity(sources.crates[index]))
  assert.equal(crates[index].spdx, "MIT")
  assert.match(readFileSync(join(path, "Cargo.toml"), "utf8"), /license = "MIT"/)
  assert.match(readFileSync(join(path, "quickjs/LICENSE"), "utf8"), /The MIT License/)
})

test("the folding tool matches the runtime's Binaryen release", () => {
  const { optimizer } = lock
  assert.equal(optimizer.linuxX64Sha256, programOptimizer.linuxX64Sha256)
  assert.equal(optimizer.archiveSha256, programOptimizer.archiveSha256)
  assert.equal(optimizer.archive, programOptimizer.archive)
  assert.ok(programOptimizer.version.includes(`version ${optimizer.version} `))
})
