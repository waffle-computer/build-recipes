import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"

/** XZ's tests/files/README defines the result by filename. */
export default (async ({ run, listTestFiles }) => {
  const cases = listTestFiles("files").filter((file) => file.endsWith(".xz"))
  assert.ok(cases.includes("good-1-check-crc64.xz"))
  assert.ok(cases.includes("bad-0-empty-truncated.xz"))
  for (const file of cases) {
    const result = await run("xzdec", [`files/${file}`])
    // tests/test_files.sh: xzdec silently decodes an unsupported check ID.
    const unsupportedCheck = file === "unsupported-check.xz"
    if (!file.startsWith("good-") && !unsupportedCheck) {
      assert.notEqual(result.code, 0, file)
      continue
    }
    assert.equal(result.code, 0, `${file}: ${result.stderr}`)
    if (file === "good-1-check-crc64.xz" || unsupportedCheck) {
      assert.equal(new TextDecoder().decode(result.stdout), "Hello\nWorld!\n")
    }
  }
}) satisfies LibraryTest
