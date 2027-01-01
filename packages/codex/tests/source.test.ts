import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { crates, mxc, prepareSources, root, upstream } from "../scripts/source.ts"

test("the lock names every patch, and gives a reason for each", () => {
  const all = crates.map(({ patch }) => patch).concat(upstream.patches, mxc.patch)
  const listed = all.map(({ file }) => file)
  const present = readdirSync(join(root, "patches"), { recursive: true })
    .map((name) => `patches/${name}`)
    .filter((name) => name.endsWith(".patch"))
  assert.deepEqual(listed.toSorted(), present.toSorted())
  for (const { why } of [mxc].concat(crates as never[], upstream.patches as never[]))
    assert.match(why, /\.$/)
})

test("the pinned sources have the licenses that the lock names, and every patch applies", async () => {
  const { workspace, config } = await prepareSources()
  assert.match(readFileSync(join(workspace, "../LICENSE"), "utf8"), /Apache License\s+Version 2\.0/)
  assert.match(readFileSync(join(workspace, "Cargo.toml"), "utf8"), /license = "Apache-2\.0"/)
  const table = readFileSync(config, "utf8")
  for (const { name, version } of crates) assert.ok(table.includes(`"${name}-${version}"`))
})
