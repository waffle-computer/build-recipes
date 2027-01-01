import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { prepareSource, upstream } from "../scripts/source.ts"
import recording from "./linux-recording.json" with { type: "json" }

test("the pinned release has the tag's commit, the tracked licenses and upstream's lockfile", async () => {
  const source = await prepareSource()
  const lockfile = readFileSync(join(source, "Cargo.lock"), "utf8")
  assert.ok(lockfile.includes(`name = "xan"\nversion = "${upstream.version}"`))
})

test("the Linux answers were recorded from the pinned release", () => {
  assert.equal(recording.source, upstream.archive.sha256)
  assert.deepEqual(recording.cases[0]?.run[0], {
    argv: ["xan", "--version"],
    status: 0,
    stdout: `${upstream.version}\n`,
    stderr: "",
  })
})
