// Replays the behavior cases of the WASI tests against a native build of the pinned ripgrep.
import assert from "node:assert/strict"
import { spawnSync, type SpawnSyncReturns } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { rgCases, rgFiles } from "../tests/helpers/rg-fixtures.ts"

const native = process.argv[2]
assert.ok(native && process.argv.length === 3, "Usage: test-rg-native.ts <rg executable>")

const scratch = await mkdtemp(resolve(import.meta.dirname, "../.build/rg-fixtures-"))
try {
  for (const [name, text] of Object.entries(rgFiles)) {
    const path = resolve(scratch, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text)
  }
  for (const fixture of rgCases) {
    const result: SpawnSyncReturns<string> = spawnSync(native, fixture.args, {
      cwd: scratch,
      input: fixture.stdin,
      encoding: "utf8",
    })
    if (result.error) throw result.error
    assert.equal(result.status, fixture.status, fixture.name)
    assert.equal(result.stdout, fixture.stdout, fixture.name)
    if (fixture.error) assert.ok(result.stderr.includes(fixture.error), result.stderr)
    else assert.equal(result.stderr, "", fixture.name)
  }
  console.log(`ripgrep native: ${rgCases.length} behavior cases passed`)
} finally {
  await rm(scratch, { recursive: true, force: true })
}
