import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"

const INPUT = new TextEncoder().encode("zlib on waffle\n".repeat(4096))

export default (async ({ run }) => {
  const example = await run("example", ["example.gz"])
  assert.equal(example.code, 0, example.stderr)
  const compressed = await run("minigzip", ["-9"], { stdin: INPUT })
  assert.equal(compressed.code, 0, compressed.stderr)
  assert.ok(compressed.stdout.length < INPUT.length / 50, "minigzip -9 compresses repetitive text")
  const restored = await run("minigzip", ["-d"], { stdin: compressed.stdout })
  assert.equal(restored.code, 0, restored.stderr)
  assert.deepEqual(restored.stdout, INPUT)
}) satisfies LibraryTest
